import crypto from 'node:crypto';
import Fastify from 'fastify';
import { afterEach, describe, expect, test } from 'vitest';
import { registerAuth } from '../src/auth.ts';
import { config } from '../src/config.ts';

const apps: { close: () => Promise<unknown> }[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
  config.appPassword = '';
});

async function build(password: string) {
  config.appPassword = password;
  const app = Fastify();
  registerAuth(app);
  app.get('/api/thing', async () => ({ thing: 1 }));
  app.get('/stream/x', async () => 'stream');
  app.get('/index.html', async () => 'page');
  await app.ready();
  apps.push(app);
  return app;
}

const sessionToken = (pw: string) => crypto.createHmac('sha256', pw).update('lumen-session').digest('base64url');

describe('auth disabled (no APP_PASSWORD)', () => {
  test('every route is open', async () => {
    const app = await build('');
    expect((await app.inject('/api/thing')).json()).toEqual({ thing: 1 });
    expect((await app.inject('/stream/x')).body).toBe('stream');
    expect((await app.inject('/index.html')).statusCode).toBe(200);
  });

  test('status reports not required, login is a no-op', async () => {
    const app = await build('');
    expect((await app.inject('/api/auth')).json()).toEqual({ required: false, ok: true });
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'anything' } });
    expect(login.json()).toEqual({ ok: true });
    expect(login.headers['set-cookie']).toBeUndefined();
  });
});

describe('auth enabled', () => {
  test('gates /api/* and /stream/* but not other paths or /api/auth*', async () => {
    const app = await build('secret');
    const api = await app.inject('/api/thing');
    expect(api.statusCode).toBe(401);
    expect(api.json()).toMatchObject({ message: 'Login required' });
    expect((await app.inject('/stream/x')).statusCode).toBe(401);
    expect((await app.inject('/index.html')).statusCode).toBe(200);
    expect((await app.inject('/api/auth')).json()).toEqual({ required: true, ok: false });
  });

  test('rejects wrong, missing and same-length-wrong passwords', async () => {
    const app = await build('secret');
    for (const payload of [{ password: 'nope' }, { password: 'secreX' }, {}]) {
      const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ message: 'Wrong password' });
    }
    const noBody = await app.inject({ method: 'POST', url: '/api/auth/login' });
    expect(noBody.statusCode).toBe(401);
  });

  test('login sets the session cookie, which unlocks gated routes', async () => {
    const app = await build('secret');
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'secret' } });
    expect(login.json()).toEqual({ ok: true });
    const token = sessionToken('secret');
    expect(login.headers['set-cookie']).toBe(`lumen_auth=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`);

    const cookie = `other=a=b; lumen_auth=${encodeURIComponent(token)}; x=y`;
    expect((await app.inject({ url: '/api/thing', headers: { cookie } })).json()).toEqual({ thing: 1 });
    expect((await app.inject({ url: '/stream/x', headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/auth', headers: { cookie } })).json()).toEqual({ required: true, ok: true });
  });

  test('wrong or foreign cookies are rejected', async () => {
    const app = await build('secret');
    const wrongSameLength = sessionToken('other!');
    for (const cookie of [`lumen_auth=${wrongSameLength}`, 'lumen_auth=short', 'something=else', `lumen_auth_x=${sessionToken('secret')}`]) {
      expect((await app.inject({ url: '/api/thing', headers: { cookie } })).statusCode).toBe(401);
    }
  });

  test('logout clears the cookie', async () => {
    const app = await build('secret');
    const res = await app.inject({ method: 'POST', url: '/api/auth/logout' });
    expect(res.json()).toEqual({ ok: true });
    expect(res.headers['set-cookie']).toBe('lumen_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  });
});
