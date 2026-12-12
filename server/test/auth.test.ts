import crypto from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  FILE_LINK_SECONDS,
  loginLimits,
  PENDING_MS,
  PENDING_TRIES,
  registerAuth,
  resetLoginLimits,
  resetTotp,
  signedFileUrl,
} from '../src/auth.ts';
import { config } from '../src/config.ts';
import { sql } from '../src/db.ts';
import { base32Decode, totp } from '../src/totp.ts';

const apps: { close: () => Promise<unknown> }[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(apps.splice(0).map((a) => a.close()));
  config.appPassword = '';
  resetLoginLimits();
  resetTotp();
});

async function build(password: string, trustProxy: string[] | false = false) {
  config.appPassword = password;
  const app = Fastify({ trustProxy });
  registerAuth(app);
  app.get('/api/thing', async () => ({ thing: 1 }));
  app.get('/stream/x', async () => 'stream');
  app.get('/api/downloads/:id/file', async () => 'mp4');
  app.get('/api/authx', async () => 'not auth');
  app.get('/index.html', async () => 'page');
  await app.ready();
  apps.push(app);
  return app;
}

/** The code an authenticator app shows now (or `steps` steps away). */
const codeFor = (secret: string, steps = 0) => totp(base32Decode(secret), Date.now() + steps * 30_000);

/** Moves the clock by `ms` for the rest of the test. */
const shiftClock = (ms: number) => {
  const real = Date.now;
  vi.spyOn(Date, 'now').mockImplementation(() => real() + ms);
};

const cookieOf = (res: { cookies: { name: string; value: string }[] }, name: string) => res.cookies.find((c) => c.name === name)?.value;

async function password(app: FastifyInstance, pw = 'secret', remoteAddress = '127.0.0.1') {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: pw }, remoteAddress });
  return { res, cookie: `lumen_pending=${cookieOf(res, 'lumen_pending')}` };
}

const sendCode = (app: FastifyInstance, cookie: string, code: unknown, remoteAddress = '127.0.0.1') =>
  app.inject({ method: 'POST', url: '/api/auth/totp', payload: { code }, headers: { cookie }, remoteAddress });

/** Password, enrollment and the first code: returns the session cookie and the secret. */
async function enroll(app: FastifyInstance) {
  const { cookie } = await password(app);
  const { secret } = (await app.inject({ url: '/api/auth/enroll', headers: { cookie } })).json();
  const res = await sendCode(app, cookie, codeFor(secret));
  expect(res.json()).toEqual({ ok: true });
  return { secret, session: `lumen_auth=${cookieOf(res, 'lumen_auth')}` };
}

const expectedSession = (pw: string, secret: string) => {
  const key = crypto.createHmac('sha256', pw).update(`lumen-key:${secret}`).digest('base64url');
  return crypto.createHmac('sha256', key).update('lumen-session').digest('base64url');
};

describe('auth disabled (no APP_PASSWORD)', () => {
  test('every route is open', async () => {
    const app = await build('');
    expect((await app.inject('/api/thing')).json()).toEqual({ thing: 1 });
    expect((await app.inject('/stream/x')).body).toBe('stream');
    expect((await app.inject('/index.html')).statusCode).toBe(200);
  });

  test('download links are plain', () => {
    config.appPassword = '';
    expect(signedFileUrl('d1')).toBe('/api/downloads/d1/file');
  });

  test('status reports not required, login is a no-op, and there is no second step', async () => {
    const app = await build('');
    expect((await app.inject('/api/auth')).json()).toEqual({ required: false, ok: true, pending: null });
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'anything' } });
    expect(login.json()).toEqual({ ok: true });
    expect(login.headers['set-cookie']).toBeUndefined();
    expect((await app.inject('/api/auth/enroll')).statusCode).toBe(404);
    expect((await sendCode(app, '', '123456')).statusCode).toBe(404);
  });
});

describe('auth enabled', () => {
  test('gates /api/*, but not streams (random session ids), other paths or /api/auth*', async () => {
    const app = await build('secret');
    const api = await app.inject('/api/thing');
    expect(api.statusCode).toBe(401);
    expect(api.json()).toMatchObject({ message: 'Login required' });
    expect((await app.inject('/index.html')).statusCode).toBe(200);
    expect((await app.inject('/api/auth')).json()).toEqual({ required: true, ok: false, pending: null });
  });

  test('rejects wrong, missing and same-length-wrong passwords', async () => {
    const app = await build('secret');
    for (const payload of [{ password: 'nope' }, { password: 'secreX' }, {}]) {
      const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ message: 'Wrong password' });
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    const noBody = await app.inject({ method: 'POST', url: '/api/auth/login' });
    expect(noBody.statusCode).toBe(401);
  });

  test('the right password alone grants only a short-lived pending cookie, not a session', async () => {
    const app = await build('secret');
    const { res, cookie } = await password(app);
    expect(res.json()).toEqual({ ok: false, next: 'enroll' });
    expect(res.headers['set-cookie']).toMatch(/^lumen_pending=[\w-]{43}; Path=\/api\/auth; HttpOnly; SameSite=Strict; Max-Age=300$/);
    expect(cookieOf(res, 'lumen_auth')).toBeUndefined();
    // The pending cookie is not a session.
    expect((await app.inject({ url: '/api/thing', headers: { cookie } })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/auth', headers: { cookie } })).json()).toEqual({ required: true, ok: false, pending: 'enroll' });
    // A made-up pending cookie is nothing.
    expect((await app.inject({ url: '/api/auth', headers: { cookie: 'lumen_pending=made-up' } })).json().pending).toBeNull();
  });

  test('first login: enrollment shows the same secret until a code confirms it, then never again', async () => {
    const app = await build('secret');
    const { cookie } = await password(app);
    const first = await app.inject({ url: '/api/auth/enroll', headers: { cookie, host: 'tv.example.com:8787' } });
    expect(first.headers['cache-control']).toBe('no-store');
    const e = first.json();
    expect(e.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(e.grouped).toBe(e.secret.match(/.{4}/g).join(' '));
    expect(e.otpauthUrl).toBe(`otpauth://totp/Lumen%20TV:tv.example.com?secret=${e.secret}&issuer=Lumen%20TV&algorithm=SHA1&digits=6&period=30`);
    expect(e.qr).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(Buffer.from(e.qr.split(',')[1], 'base64').toString()).toContain('<svg');

    // Refreshing, or another password login, shows the same secret (it isn't rotated).
    const again = await password(app);
    expect((await app.inject({ url: '/api/auth/enroll', headers: { cookie: again.cookie } })).json().secret).toBe(e.secret);
    expect(sql.get('SELECT enrolled FROM totp')).toEqual({ enrolled: 0 });

    // A wrong code doesn't enroll.
    const wrong = await sendCode(app, cookie, codeFor(e.secret, 5));
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json()).toMatchObject({ message: 'Wrong code' });
    expect(sql.get('SELECT enrolled FROM totp')).toEqual({ enrolled: 0 });

    // The right one does, and logs in.
    const ok = await sendCode(app, cookie, codeFor(e.secret).replace(/(\d{3})/, '$1 '));
    expect(ok.json()).toEqual({ ok: true });
    expect(ok.headers['set-cookie']).toEqual([
      `lumen_auth=${expectedSession('secret', e.secret)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`,
      'lumen_pending=; Path=/api/auth; HttpOnly; SameSite=Strict; Max-Age=0',
    ]);
    expect(sql.get('SELECT enrolled FROM totp')).toEqual({ enrolled: 1 });
    const session = `lumen_auth=${cookieOf(ok, 'lumen_auth')}`;
    expect((await app.inject({ url: '/api/thing', headers: { cookie: session } })).json()).toEqual({ thing: 1 });
    expect((await app.inject({ url: '/api/auth', headers: { cookie: session } })).json()).toEqual({ required: true, ok: true, pending: null });

    // The pending login was used up.
    expect((await sendCode(app, cookie, codeFor(e.secret, 1))).statusCode).toBe(401);
    // Once enrolled the secret is never shown again; the next login asks for a code.
    const next = await password(app);
    expect(next.res.json()).toEqual({ ok: false, next: 'totp' });
    const refused = await app.inject({ url: '/api/auth/enroll', headers: { cookie: next.cookie } });
    expect(refused.statusCode).toBe(409);
    expect(refused.body).not.toContain(e.secret);
    expect((await app.inject({ url: '/api/auth', headers: { cookie: next.cookie } })).json().pending).toBe('totp');
  });

  test('a code before enrollment started (no secret yet) is wrong', async () => {
    const app = await build('secret');
    const { cookie } = await password(app);
    expect((await sendCode(app, cookie, '123456')).json()).toMatchObject({ message: 'Wrong code' });
  });

  test('the code step needs a valid pending cookie', async () => {
    const app = await build('secret');
    await enroll(app);
    for (const cookie of ['', 'lumen_pending=nope', 'lumen_auth=x']) {
      const res = await sendCode(app, cookie, '123456');
      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ message: 'Sign-in expired. Enter your password again.' });
      expect((await app.inject({ url: '/api/auth/enroll', headers: { cookie } })).statusCode).toBe(401);
    }
  });

  test('pending logins expire after 5 minutes (and expired ones are pruned)', async () => {
    const app = await build('secret');
    const { secret } = await enroll(app);
    const { cookie } = await password(app);
    shiftClock(PENDING_MS + 1000);
    expect((await app.inject({ url: '/api/auth', headers: { cookie } })).json().pending).toBeNull();
    expect((await sendCode(app, cookie, codeFor(secret, 1))).statusCode).toBe(401);
    // A new password login prunes the expired entry and works.
    const old = await password(app);
    vi.restoreAllMocks();
    shiftClock(PENDING_MS * 2 + 2000);
    const fresh = await password(app); // prunes `old`
    expect((await app.inject({ url: '/api/auth', headers: { cookie: old.cookie } })).json().pending).toBeNull();
    expect((await sendCode(app, fresh.cookie, codeFor(secret))).json()).toEqual({ ok: true });
  });

  test('replay: a code (or an older step) works once', async () => {
    const app = await build('secret');
    const { secret } = await enroll(app); // used the current step
    const a = await password(app);
    expect((await sendCode(app, a.cookie, codeFor(secret))).json()).toMatchObject({ message: 'Wrong code' });
    expect((await sendCode(app, a.cookie, codeFor(secret, -1))).json()).toMatchObject({ message: 'Wrong code' });
    // The next step's code (within the ±1 window) is new.
    expect((await sendCode(app, a.cookie, codeFor(secret, 1))).json()).toEqual({ ok: true });
    const b = await password(app);
    expect((await sendCode(app, b.cookie, codeFor(secret, 1))).statusCode).toBe(401);
    expect((await sendCode(app, b.cookie, codeFor(secret))).statusCode).toBe(401);
  });

  test('two requests racing with the same code: only one wins', async () => {
    const app = await build('secret');
    const { secret } = await enroll(app);
    const [a, b] = [await password(app), await password(app)];
    const code = codeFor(secret, 1);
    const results = await Promise.all([sendCode(app, a.cookie, code), sendCode(app, b.cookie, code)]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 401]);
  });

  test('accepts codes one step either side, not two', async () => {
    const app = await build('secret');
    const { secret } = await enroll(app);
    const a = await password(app);
    expect((await sendCode(app, a.cookie, codeFor(secret, 2))).statusCode).toBe(401);
    shiftClock(60_000); // two steps on: the enrollment step is far behind
    expect((await sendCode(app, a.cookie, codeFor(secret, -1))).json()).toEqual({ ok: true });
  });

  test('five wrong codes use up a pending login', async () => {
    const app = await build('secret');
    const { secret } = await enroll(app);
    const { cookie } = await password(app);
    for (let i = 0; i < PENDING_TRIES; i++) expect((await sendCode(app, cookie, 'xxxxxx')).json()).toMatchObject({ message: 'Wrong code' });
    expect((await sendCode(app, cookie, codeFor(secret, 1))).json()).toMatchObject({ message: 'Sign-in expired. Enter your password again.' });
  });

  test('sessions are keyed on the enrolled secret: the password alone cannot make one', async () => {
    const app = await build('secret');
    const { session } = await enroll(app);
    const passwordOnly = crypto.createHmac('sha256', 'secret').update('lumen-session').digest('base64url');
    for (const cookie of [`lumen_auth=${passwordOnly}`, 'lumen_auth=short', 'something=else', `lumen_auth_x=${session.split('=')[1]}`]) {
      expect((await app.inject({ url: '/api/thing', headers: { cookie } })).statusCode).toBe(401);
    }
    const cookie = `other=a=b; ${session.replace('=', '=' + '')}; x=y`;
    expect((await app.inject({ url: '/api/thing', headers: { cookie } })).json()).toEqual({ thing: 1 });
    expect((await app.inject({ url: '/stream/x', headers: { cookie } })).statusCode).toBe(200);
  });

  test('reset forgets the authenticator: sessions and signed links stop working, the next login enrolls again', async () => {
    const app = await build('secret');
    const { secret, session } = await enroll(app);
    const link = signedFileUrl('d1');
    expect((await app.inject(link)).body).toBe('mp4');
    expect(resetTotp()).toBe(true);
    expect(resetTotp()).toBe(false);
    expect((await app.inject({ url: '/api/thing', headers: { cookie: session } })).statusCode).toBe(401);
    expect((await app.inject(link)).statusCode).toBe(401);
    expect(signedFileUrl('d1')).toBe('/api/downloads/d1/file'); // no key until enrolled again
    const { res, cookie } = await password(app);
    expect(res.json().next).toBe('enroll');
    const fresh = (await app.inject({ url: '/api/auth/enroll', headers: { cookie } })).json().secret;
    expect(fresh).not.toBe(secret);
  });

  test('stream URLs work without the cookie (AirPlay receivers fetch them directly)', async () => {
    const app = await build('secret');
    expect((await app.inject('/stream/x')).body).toBe('stream');
  });

  test('signed download links work without the cookie until they expire', async () => {
    const app = await build('secret');
    await enroll(app);
    const url = signedFileUrl('a b');
    expect(url).toMatch(/^\/api\/downloads\/a%20b\/file\?exp=\d+&sig=[\w-]+$/);
    expect((await app.inject(url)).body).toBe('mp4');
    const old = signedFileUrl('a b', Date.now() - FILE_LINK_SECONDS * 1000 - 5000);
    const other = signedFileUrl('other').replace('/other/', '/a%20b/');
    for (const bad of [old, other, url.replace(/sig=.*/, 'sig=x'), url.replace(/&sig=.*/, ''), '/api/downloads/a/file', url.replace('/file', '/info')]) {
      expect((await app.inject(bad)).statusCode).toBe(401);
    }
  });

  test('logout clears the session and any pending login', async () => {
    const app = await build('secret');
    await enroll(app);
    const { cookie } = await password(app);
    const res = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } });
    expect(res.json()).toEqual({ ok: true });
    expect(res.headers['set-cookie']).toEqual([
      'lumen_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
      'lumen_pending=; Path=/api/auth; HttpOnly; SameSite=Strict; Max-Age=0',
    ]);
    expect((await app.inject({ url: '/api/auth', headers: { cookie } })).json().pending).toBeNull();
    // Without a pending login, logout still clears the cookies.
    expect((await app.inject({ method: 'POST', url: '/api/auth/logout' })).headers['set-cookie']).toHaveLength(2);
  });
});

describe('auth enabled: hardening', () => {
  test('percent-encoded paths are checked as the route they reach', async () => {
    const app = await build('secret');
    await enroll(app);
    for (const url of ['/%61pi/thing', '/api/%74hing', '/%61pi/thing?x=1', '/%61%70%69/thing', '/api/authx', '/%61pi/downloads/x/file']) {
      expect((await app.inject(url)).statusCode, url).toBe(401);
    }
    // Unmatched paths are judged by their decoded form (a bad escape is kept as is).
    expect((await app.inject('/%61pi/nothing')).statusCode).toBe(401);
    expect((await app.inject('/%E0%A4%A/x')).statusCode).toBe(400); // the router refuses a malformed escape
    // Signed links: the decoded id is what's signed.
    expect((await app.inject(signedFileUrl('a b').replace('/api/', '/%61pi/'))).body).toBe('mp4');
  });

  test('signed links are refused before enrollment even with a well-formed signature', async () => {
    const app = await build('secret');
    const exp = Math.floor(Date.now() / 1000) + 60;
    const sig = crypto.createHmac('sha256', 'secret').update(`file:d1:${exp}`).digest('base64url');
    expect((await app.inject(`/api/downloads/d1/file?exp=${exp}&sig=${sig}`)).statusCode).toBe(401);
  });

  test('too many wrong passwords lock logins for a while; a full login clears the count', async () => {
    const app = await build('secret');
    const { secret } = await enroll(app);
    const login = (pw: string, remoteAddress = '10.0.0.1') => password(app, pw, remoteAddress).then((r) => r.res);
    for (let i = 0; i < loginLimits.maxFails - 1; i++) expect((await login('nope')).statusCode).toBe(401);
    // The password alone doesn't clear the count; the code does.
    const ok = await password(app, 'secret', '10.0.0.1');
    expect(ok.res.statusCode).toBe(200);
    expect((await sendCode(app, ok.cookie, codeFor(secret, 1), '10.0.0.1')).statusCode).toBe(200);
    for (let i = 0; i < loginLimits.maxFails; i++) expect((await login('nope')).statusCode).toBe(401);
    const locked = await login('secret');
    expect(locked.statusCode).toBe(429);
    expect(locked.json().message).toBe('Too many wrong passwords. Try again in 15 min.');
    expect((await login('secret', '10.0.0.2')).statusCode).toBe(200); // other clients aren't affected

    // The window passes.
    shiftClock(loginLimits.windowMs + 1000);
    expect((await login('nope')).statusCode).toBe(401); // a new window
    expect((await login('secret')).statusCode).toBe(200);
  });

  test('wrong codes count toward the same lockout, and a locked address cannot try codes', async () => {
    const app = await build('secret');
    const { secret } = await enroll(app);
    const ip = '10.0.0.3';
    const spare = await password(app, 'secret', ip);
    let p = await password(app, 'secret', ip);
    for (let i = 0; i < loginLimits.maxFails; i++) {
      if (i % PENDING_TRIES === 0 && i) p = await password(app, 'secret', ip);
      expect((await sendCode(app, p.cookie, '000000', ip)).statusCode).toBe(401);
    }
    const fresh = await password(app, 'secret', ip);
    expect(fresh.res.statusCode).toBe(429);
    const blocked = await sendCode(app, spare.cookie, codeFor(secret, 1), ip);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().message).toBe('Too many wrong codes. Try again in 15 min.');
  });

  test('a correct password while not locked does not reset the count (no endless code guessing)', async () => {
    const app = await build('secret');
    await enroll(app);
    const ip = '10.0.0.4';
    for (let i = 0; i < loginLimits.maxFails - 1; i++) expect((await password(app, 'nope', ip)).res.statusCode).toBe(401);
    const p = await password(app, 'secret', ip);
    expect((await sendCode(app, p.cookie, '000000', ip)).statusCode).toBe(401);
    expect((await password(app, 'secret', ip)).res.statusCode).toBe(429);
  });

  test('old entries are pruned once many addresses failed', async () => {
    const app = await build('secret');
    for (let i = 0; i < 1001; i++) await app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'x' }, remoteAddress: `10.1.${i >> 8}.${i & 255}` });
    shiftClock(loginLimits.windowMs + 1000);
    const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'x' }, remoteAddress: '10.9.9.9' });
    expect(res.statusCode).toBe(401);
  });

  test('cookies are Secure over HTTPS (X-Forwarded-Proto from a trusted proxy)', async () => {
    const app = await build('secret', ['10.0.2.2']);
    const headers = { 'x-forwarded-proto': 'https' };
    const remoteAddress = '10.0.2.2';
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'secret' }, headers, remoteAddress });
    expect(login.headers['set-cookie']).toMatch(/; Secure$/);
    const cookie = `lumen_pending=${cookieOf(login, 'lumen_pending')}`;
    const { secret } = (await app.inject({ url: '/api/auth/enroll', headers: { cookie } })).json();
    const res = await app.inject({ method: 'POST', url: '/api/auth/totp', payload: { code: codeFor(secret) }, headers: { ...headers, cookie }, remoteAddress });
    expect((res.headers['set-cookie'] as string[])[0]).toMatch(/; Secure$/);
  });

  test('X-Forwarded-Proto from an untrusted sender is ignored', async () => {
    const trusted = await build('secret', ['10.0.2.2']);
    const headers = { 'x-forwarded-proto': 'https' };
    const fromOther = await trusted.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'secret' }, headers, remoteAddress: '203.0.113.9' });
    expect(fromOther.headers['set-cookie']).not.toMatch(/Secure/);
    const noProxy = await build('secret');
    const ignored = await noProxy.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'secret' }, headers, remoteAddress: '10.0.2.2' });
    expect(ignored.headers['set-cookie']).not.toMatch(/Secure/);
  });

  test('the lockout key is the client address from a trusted proxy, and a spoofed X-Forwarded-For does not help', async () => {
    const app = await build('secret', ['10.0.2.2', '172.16.0.0/12']);
    const attempt = (headers: Record<string, string>, remoteAddress: string) =>
      app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'wrong' }, headers, remoteAddress });
    // The attacker rotates the header; the proxy appends the real address, which is what counts.
    for (let i = 0; i < loginLimits.maxFails; i++) {
      expect((await attempt({ 'x-forwarded-for': `6.6.6.${i}, 198.51.100.7` }, '10.0.2.2')).statusCode).toBe(401);
    }
    expect((await attempt({ 'x-forwarded-for': '1.2.3.4, 198.51.100.7' }, '172.18.0.1')).statusCode).toBe(429);
    // Another real client behind the same proxy is not locked out.
    expect((await attempt({ 'x-forwarded-for': '198.51.100.8' }, '10.0.2.2')).statusCode).toBe(401);
    // Direct to the app (not via a trusted proxy): the header is ignored, so rotating it doesn't reset anything.
    for (let i = 0; i < loginLimits.maxFails; i++) await attempt({ 'x-forwarded-for': `9.9.9.${i}` }, '203.0.113.50');
    expect((await attempt({ 'x-forwarded-for': '8.8.8.8' }, '203.0.113.50')).statusCode).toBe(429);
  });

  test('the authenticator label is the public host name behind a trusted proxy', async () => {
    const app = await build('secret', ['10.0.2.2']);
    const { cookie } = await password(app, 'secret', '10.0.2.2');
    const headers = { cookie, host: 'lumen.internal', 'x-forwarded-host': 'tv.example.com' };
    const viaProxy = (await app.inject({ url: '/api/auth/enroll', headers, remoteAddress: '10.0.2.2' })).json();
    expect(viaProxy.otpauthUrl).toContain('Lumen%20TV:tv.example.com?');
    const direct = (await app.inject({ url: '/api/auth/enroll', headers, remoteAddress: '203.0.113.9' })).json();
    expect(direct.otpauthUrl).toContain('Lumen%20TV:lumen.internal?');
  });

  test('a missing code body is a wrong code', async () => {
    const app = await build('secret');
    await enroll(app);
    const { cookie } = await password(app);
    const res = await app.inject({ method: 'POST', url: '/api/auth/totp', headers: { cookie } });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ message: 'Wrong code' });
  });
});
