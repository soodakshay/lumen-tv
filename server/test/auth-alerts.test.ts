import Fastify from 'fastify';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { loginLimits, registerAuth, resetLoginLimits, resetTotp } from '../src/auth.ts';
import { config } from '../src/config.ts';
import { sql } from '../src/db.ts';
import { base32Decode, totp } from '../src/totp.ts';

const apps: { close: () => Promise<unknown> }[] = [];
let fetchMock: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  config.ntfyUrl = 'https://ntfy.example.com/t';
  fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(apps.splice(0).map((a) => a.close()));
  config.appPassword = '';
  config.ntfyUrl = '';
  resetLoginLimits();
  resetTotp();
  sql.run('DELETE FROM login_ips');
});

async function build() {
  config.appPassword = 'secret';
  const app = Fastify();
  registerAuth(app);
  await app.ready();
  apps.push(app);
  return app;
}

const pw = async (app: Awaited<ReturnType<typeof build>>, password: string, remoteAddress: string, headers: Record<string, string> = {}) => {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { password }, remoteAddress, headers });
  return `lumen_pending=${res.cookies.find((c) => c.name === 'lumen_pending')?.value}`;
};
const code = (app: Awaited<ReturnType<typeof build>>, cookie: string, c: string, remoteAddress: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url: '/api/auth/totp', payload: { code: c }, headers: { cookie, ...headers }, remoteAddress });

async function enroll(app: Awaited<ReturnType<typeof build>>, ip: string, headers: Record<string, string> = {}) {
  const cookie = await pw(app, 'secret', ip, headers);
  const { secret } = (await app.inject({ url: '/api/auth/enroll', headers: { cookie }, remoteAddress: ip })).json();
  await code(app, cookie, totp(base32Decode(secret), Date.now()), ip, headers);
  return secret as string;
}

const pushes = () => fetchMock.mock.calls.map(([, init]) => ({ title: (init!.headers as Record<string, string>).Title, body: String(init!.body) }));

test('the first full login from an address alerts; a known address only updates last_seen', async () => {
  const app = await build();
  const ua = { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1' };
  const secret = await enroll(app, '203.0.113.7', ua);
  await vi.waitFor(() => expect(pushes()).toHaveLength(1));
  expect(pushes()[0].title).toBe('Lumen TV: new sign-in');
  expect(pushes()[0].body).toMatch(/^IP 203\.0\.113\.7\nSafari on iOS\n\d{4}-\d\d-\d\dT/);
  expect(pushes()[0].body).not.toContain('secret');
  const row1 = sql.get<{ first_seen: number; last_seen: number }>('SELECT * FROM login_ips WHERE ip = ?', ['203.0.113.7'])!;

  // Same address again (next code step): no new alert.
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
  const cookie = await pw(app, 'secret', '203.0.113.7');
  expect((await code(app, cookie, totp(base32Decode(secret), Date.now()), '203.0.113.7')).statusCode).toBe(200);
  expect(pushes()).toHaveLength(1);
  const row2 = sql.get<{ first_seen: number; last_seen: number }>('SELECT * FROM login_ips WHERE ip = ?', ['203.0.113.7'])!;
  expect(row2.first_seen).toBe(row1.first_seen);
  expect(row2.last_seen).toBeGreaterThan(row1.last_seen);
});

test('a password alone or a wrong code records and alerts nothing', async () => {
  const app = await build();
  const cookie = await pw(app, 'secret', '203.0.113.8');
  await code(app, cookie, '000000', '203.0.113.8');
  expect(sql.all('SELECT * FROM login_ips')).toEqual([]);
  expect(pushes()).toEqual([]);
});

test('the lockout alerts once per address per window, and again in the next window', async () => {
  const app = await build();
  const ip = '198.51.100.4';
  for (let i = 0; i < loginLimits.maxFails + 3; i++) await pw(app, 'nope', ip);
  await vi.waitFor(() => expect(pushes()).toHaveLength(1));
  expect(pushes()[0].title).toBe('Lumen TV: login locked for 198.51.100.4');
  expect(pushes()[0].body).toBe('198.51.100.4 had 10 wrong passwords or codes. Locked for up to 15 min.');

  const real = Date.now;
  vi.spyOn(Date, 'now').mockImplementation(() => real() + loginLimits.windowMs + 1000);
  for (let i = 0; i < loginLimits.maxFails; i++) await pw(app, 'nope', ip);
  await vi.waitFor(() => expect(pushes()).toHaveLength(2));
});

test('wrong codes can trigger the lockout alert too', async () => {
  const app = await build();
  const ip = '198.51.100.5';
  await enroll(app, '203.0.113.50'); // another address, so enrollment exists
  fetchMock.mockClear();
  let cookie = await pw(app, 'secret', ip);
  for (let i = 0; i < loginLimits.maxFails; i++) {
    if (i % 5 === 0 && i) cookie = await pw(app, 'secret', ip);
    await code(app, cookie, '000000', ip);
  }
  await vi.waitFor(() => expect(pushes().map((p) => p.title)).toEqual(['Lumen TV: login locked for 198.51.100.5']));
});

test('an ntfy outage never blocks or fails the login', async () => {
  const app = await build();
  fetchMock.mockRejectedValue(new Error('down'));
  const cookie = await pw(app, 'secret', '203.0.113.9');
  const { secret } = (await app.inject({ url: '/api/auth/enroll', headers: { cookie }, remoteAddress: '203.0.113.9' })).json();
  const res = await code(app, cookie, totp(base32Decode(secret), Date.now()), '203.0.113.9');
  expect(res.json()).toEqual({ ok: true });
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
});

test('without NTFY_URL nothing is sent but new addresses are still recorded', async () => {
  config.ntfyUrl = '';
  const app = await build();
  await enroll(app, '203.0.113.11');
  expect(fetchMock).not.toHaveBeenCalled();
  expect(sql.all('SELECT ip FROM login_ips')).toEqual([{ ip: '203.0.113.11' }]);
});
