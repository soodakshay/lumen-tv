import crypto from 'node:crypto';
import Fastify from 'fastify';
import { afterEach, describe, expect, test } from 'vitest';
import { FILE_LINK_SECONDS, loginLimits, registerAuth, resetLoginLimits, signedFileUrl } from '../src/auth.ts';
import { config } from '../src/config.ts';

const apps: { close: () => Promise<unknown> }[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
  config.appPassword = '';
  resetLoginLimits();
});

async function build(password: string) {
  config.appPassword = password;
  const app = Fastify();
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

const sessionToken = (pw: string) => crypto.createHmac('sha256', pw).update('lumen-session').digest('base64url');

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

  test('status reports not required, login is a no-op', async () => {
    const app = await build('');
    expect((await app.inject('/api/auth')).json()).toEqual({ required: false, ok: true });
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'anything' } });
    expect(login.json()).toEqual({ ok: true });
    expect(login.headers['set-cookie']).toBeUndefined();
  });
});

describe('auth enabled', () => {
  test('gates /api/*, but not streams (random session ids), other paths or /api/auth*', async () => {
    const app = await build('secret');
    const api = await app.inject('/api/thing');
    expect(api.statusCode).toBe(401);
    expect(api.json()).toMatchObject({ message: 'Login required' });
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

  test('stream URLs work without the cookie (AirPlay receivers fetch them directly)', async () => {
    const app = await build('secret');
    expect((await app.inject('/stream/x')).body).toBe('stream');
  });

  test('signed download links work without the cookie until they expire', async () => {
    const app = await build('secret');
    const url = signedFileUrl('a b');
    expect(url).toMatch(/^\/api\/downloads\/a%20b\/file\?exp=\d+&sig=[\w-]+$/);
    expect((await app.inject(url)).body).toBe('mp4');
    const old = signedFileUrl('a b', Date.now() - FILE_LINK_SECONDS * 1000 - 5000);
    const other = signedFileUrl('other').replace('/other/', '/a%20b/');
    for (const bad of [old, other, url.replace(/sig=.*/, 'sig=x'), url.replace(/&sig=.*/, ''), '/api/downloads/a/file', url.replace('/file', '/info')]) {
      expect((await app.inject(bad)).statusCode).toBe(401);
    }
  });

  test('logout clears the cookie', async () => {
    const app = await build('secret');
    const res = await app.inject({ method: 'POST', url: '/api/auth/logout' });
    expect(res.json()).toEqual({ ok: true });
    expect(res.headers['set-cookie']).toBe('lumen_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  });
});

describe('auth enabled: hardening', () => {
  test('percent-encoded paths are checked as the route they reach', async () => {
    const app = await build('secret');
    for (const url of ['/%61pi/thing', '/api/%74hing', '/%61pi/thing?x=1', '/%61%70%69/thing', '/api/authx', '/%61pi/downloads/x/file']) {
      expect((await app.inject(url)).statusCode, url).toBe(401);
    }
    // Unmatched paths are judged by their decoded form (a bad escape is kept as is).
    expect((await app.inject('/%61pi/nothing')).statusCode).toBe(401);
    expect((await app.inject('/%E0%A4%A/x')).statusCode).toBe(400); // the router refuses a malformed escape
    // Signed links: the decoded id is what's signed.
    expect((await app.inject(signedFileUrl('a b').replace('/api/', '/%61pi/'))).body).toBe('mp4');
  });

  test('too many wrong passwords lock logins for a while; a right one clears the count', async () => {
    const app = await build('secret');
    const login = (password: string, remoteAddress = '10.0.0.1') => app.inject({ method: 'POST', url: '/api/auth/login', payload: { password }, remoteAddress });
    for (let i = 0; i < loginLimits.maxFails - 1; i++) expect((await login('nope')).statusCode).toBe(401);
    expect((await login('secret')).statusCode).toBe(200); // resets
    for (let i = 0; i < loginLimits.maxFails; i++) expect((await login('nope')).statusCode).toBe(401);
    const locked = await login('secret');
    expect(locked.statusCode).toBe(429);
    expect(locked.json().message).toBe('Too many wrong passwords. Try again in 15 min.');
    expect((await login('secret', '10.0.0.2')).statusCode).toBe(200); // other clients aren't affected

    // The window passes.
    const real = Date.now;
    Date.now = () => real() + loginLimits.windowMs + 1000;
    try {
      expect((await login('nope')).statusCode).toBe(401); // a new window
      expect((await login('secret')).statusCode).toBe(200);
    } finally {
      Date.now = real;
    }
  });

  test('old entries are pruned once many addresses failed', async () => {
    const app = await build('secret');
    const real = Date.now;
    for (let i = 0; i < 1001; i++) await app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'x' }, remoteAddress: `10.1.${i >> 8}.${i & 255}` });
    Date.now = () => real() + loginLimits.windowMs + 1000;
    try {
      const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'x' }, remoteAddress: '10.9.9.9' });
      expect(res.statusCode).toBe(401);
    } finally {
      Date.now = real;
    }
  });

  test('the cookie is Secure over HTTPS', async () => {
    const app = await build('secret');
    const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'secret' }, headers: { 'x-forwarded-proto': 'https' } });
    expect(res.headers['set-cookie']).toMatch(/; Secure$/);
  });
});
