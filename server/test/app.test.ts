import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, test, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { config } from '../src/config.ts';
import { HttpError } from '../src/http.ts';
import { tmpDir } from './helpers/feat-util.ts';

const web = tmpDir('lumen-web-');
fs.writeFileSync(path.join(web, 'index.html'), '<!doctype html><title>Lumen</title>');
fs.mkdirSync(path.join(web, 'assets'));
fs.writeFileSync(path.join(web, 'assets', 'x.js'), 'console.log(1)');
const realWebDist = config.webDist;
const realLogLevel = process.env.LOG_LEVEL;

afterEach(() => {
  config.webDist = realWebDist;
  process.env.LOG_LEVEL = realLogLevel;
  vi.restoreAllMocks();
});
afterAll(() => fs.rmSync(web, { recursive: true, force: true }));

describe('logger', () => {
  test('logger defaults to LOG_LEVEL, falling back to info', async () => {
    const silent = await buildApp();
    expect(silent.log.level).toBe('silent');
    await silent.close();

    delete process.env.LOG_LEVEL;
    const info = await buildApp();
    expect(info.log.level).toBe('info');
    await info.close();

    const off = await buildApp({ logger: false });
    expect(off.log.level).not.toBe('info');
    await off.close();
  });
});

describe('trusted proxies', () => {
  const probe = async (opts: { trustProxy?: string[] | false }) => {
    const app = await buildApp({ logger: false, ...opts });
    app.get('/api/__test/who', async (req) => ({ ip: req.ip, proto: req.protocol }));
    return app;
  };
  const ask = (app: Awaited<ReturnType<typeof probe>>, remoteAddress: string) =>
    app.inject({ url: '/api/__test/who', remoteAddress, headers: { 'x-forwarded-for': '198.51.100.7', 'x-forwarded-proto': 'https' } });

  test('by default X-Forwarded-* is ignored (config.trustProxy is off)', async () => {
    const app = await probe({});
    expect((await ask(app, '10.0.2.2')).json()).toEqual({ ip: '10.0.2.2', proto: 'http' });
    await app.close();
  });

  test('TRUST_PROXY addresses may set the client address and protocol; others may not', async () => {
    const app = await probe({ trustProxy: ['10.0.2.2'] });
    expect((await ask(app, '10.0.2.2')).json()).toEqual({ ip: '198.51.100.7', proto: 'https' });
    expect((await ask(app, '203.0.113.9')).json()).toEqual({ ip: '203.0.113.9', proto: 'http' });
    await app.close();
  });

  test('the option falls back to config.trustProxy', async () => {
    config.trustProxy = ['10.0.2.2'];
    try {
      const app = await probe({});
      expect((await ask(app, '10.0.2.2')).json().ip).toBe('198.51.100.7');
      await app.close();
    } finally {
      config.trustProxy = false;
    }
  });
});

describe('error handler', () => {
  test('maps errors to { error } with their status code; logs only 5xx', async () => {
    const app = await buildApp();
    const logged: unknown[] = [];
    app.addHook('onRequest', async (req) => {
      vi.spyOn(req.log, 'error').mockImplementation((e: unknown) => void logged.push(e));
    });
    app.get('/api/__test/http', async () => {
      throw new HttpError(418, 'teapot');
    });
    app.get('/api/__test/plain', async () => {
      throw new Error('kaput');
    });
    app.get('/api/__test/blank', async () => {
      throw new Error('');
    });
    app.get('/api/__test/badcode', async () => {
      throw Object.assign(new Error('weird'), { statusCode: 'abc' });
    });

    const teapot = await app.inject('/api/__test/http');
    expect(teapot.statusCode).toBe(418);
    expect(teapot.json()).toEqual({ error: 'teapot' });
    expect(logged).toHaveLength(0);

    const plain = await app.inject('/api/__test/plain');
    expect(plain.statusCode).toBe(500);
    expect(plain.json()).toEqual({ error: 'kaput' });
    expect(logged).toHaveLength(1);
    expect((logged[0] as Error).message).toBe('kaput');

    const blank = await app.inject('/api/__test/blank');
    expect(blank.statusCode).toBe(500);
    expect(blank.json()).toEqual({ error: 'Server error' });

    const bad = await app.inject('/api/__test/badcode');
    expect(bad.statusCode).toBe(500);
    expect(bad.json()).toEqual({ error: 'weird' });
    expect(logged).toHaveLength(3);

    // Fastify's own errors (malformed JSON body) keep their 4xx code.
    const badJson = await app.inject({ method: 'POST', url: '/api/portals', headers: { 'content-type': 'application/json' }, payload: '{nope' });
    expect(badJson.statusCode).toBe(400);
    expect(badJson.json().error).toMatch(/JSON/i);
    expect(logged).toHaveLength(3);
    await app.close();
  });
});

describe('routes and static build', () => {
  test('without a web build, unknown routes get Fastify’s default 404', async () => {
    const app = await buildApp({ logger: false });
    const res = await app.inject('/live');
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ statusCode: 404, error: 'Not Found' });
    // API routes are registered.
    expect((await app.inject('/api/portals')).json()).toEqual([]);
    expect((await app.inject('/api/auth')).json()).toEqual({ required: false, ok: true, pending: null });
    await app.close();
  });

  test('serves the web build with cache headers and SPA fallback', async () => {
    config.webDist = web;
    const app = await buildApp({ logger: false });

    const root = await app.inject('/');
    expect(root.statusCode).toBe(200);
    expect(root.headers['content-type']).toMatch(/text\/html/);
    expect(root.headers['cache-control']).toBe('no-cache');
    expect(root.body).toContain('<title>Lumen</title>');

    const asset = await app.inject('/assets/x.js');
    expect(asset.statusCode).toBe(200);
    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(asset.body).toBe('console.log(1)');

    const staleAsset = await app.inject('/assets/missing.js');
    expect(staleAsset.statusCode).toBe(404);
    expect(staleAsset.json()).toEqual({ error: 'Not found' });

    for (const url of ['/live', '/movies/10?x=1']) {
      const spa = await app.inject(url);
      expect(spa.statusCode, url).toBe(200);
      expect(spa.headers['cache-control']).toBe('no-cache');
      expect(spa.body).toContain('<title>Lumen</title>');
    }

    for (const req of [
      { method: 'GET' as const, url: '/api/unknown' },
      { method: 'GET' as const, url: '/stream/a/b/c' },
      { method: 'POST' as const, url: '/live' },
    ]) {
      const res = await app.inject(req);
      expect(res.statusCode, req.url).toBe(404);
      expect(res.json()).toEqual({ error: 'Not found' });
    }

    // Real API routes still win over the static handler.
    expect((await app.inject('/api/portals')).statusCode).toBe(200);
    await app.close();
  });
});

test('every response carries the security headers (no framing, no sniffing, same-origin referrers)', async () => {
  config.webDist = web;
  const app = await buildApp({ logger: false });
  for (const url of ['/', '/api/auth', '/assets/x.js', '/nope/missing']) {
    const res = await app.inject(url);
    expect(res.headers, url).toMatchObject({
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'content-security-policy': "frame-ancestors 'none'",
      'referrer-policy': 'same-origin',
    });
  }
  await app.close();
});
