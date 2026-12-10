import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, test } from 'vitest';
import { fetchFollow } from '../src/http.ts';
import { StalkerClient } from '../src/stalker.ts';
import { MOCK_MAC, type MockPortal, startMockPortal } from './helpers/mockPortal.ts';

const servers: http.Server[] = [];
let portal: MockPortal | null = null;

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  await portal?.close();
  portal = null;
});

/** Start a tiny server on 127.0.0.1; returns its base URL. */
async function serve(handler: http.RequestListener): Promise<string> {
  const s = http.createServer(handler);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

test('fetchFollow keeps headers across a cross-host redirect and reports the final URL', async () => {
  let seen: http.IncomingHttpHeaders = {};
  const target = await serve((req, res) => {
    seen = req.headers;
    res.end('ok');
  });
  // "localhost" vs "127.0.0.1" is a different origin, which is what makes plain fetch drop the cookie.
  const front = await serve((req, res) => {
    res.writeHead(302, { location: `${target.replace('127.0.0.1', 'localhost')}${req.url}` });
    res.end();
  });
  const { res, url } = await fetchFollow(`${front}/a?x=1`, { headers: { Cookie: 'mac=1', Authorization: 'Bearer t' } });
  expect(await res.text()).toBe('ok');
  expect(url).toBe(`${target.replace('127.0.0.1', 'localhost')}/a?x=1`);
  expect(seen).toMatchObject({ cookie: 'mac=1', authorization: 'Bearer t' });
});

test('fetchFollow resolves relative locations and gives up after maxHops', async () => {
  let hits = 0;
  const base = await serve((req, res) => {
    hits++;
    res.writeHead(302, { location: '/loop' });
    res.end();
  });
  const { res, url } = await fetchFollow(`${base}/start`, { headers: {} }, 2);
  expect(res.status).toBe(302);
  expect(url).toBe(`${base}/loop`);
  expect(hits).toBe(3);
});

test('fetchFollow returns a 3xx without a Location as-is', async () => {
  const base = await serve((_req, res) => {
    res.writeHead(304);
    res.end();
  });
  const { res, url } = await fetchFollow(`${base}/x`, { headers: {} });
  expect(res.status).toBe(304);
  expect(url).toBe(`${base}/x`);
});

test('a portal that redirects to another host still gets the MAC cookie, and the client switches to the final API', async () => {
  portal = await startMockPortal();
  const finalBase = portal.base.replace('127.0.0.1', 'localhost');
  const front = await serve((req, res) => {
    res.writeHead(302, { location: `${finalBase}${req.url}` });
    res.end();
  });
  const onApiUrl = (u: string) => apiUrls.push(u);
  const apiUrls: string[] = [];
  const c = new StalkerClient({ url: `${front}/`, mac: MOCK_MAC }, onApiUrl);
  expect(await c.liveGenres()).toEqual(portal.state.genres);
  expect(c.apiUrl).toBe(`${finalBase}/stalker_portal/server/load.php`);
  expect(apiUrls).toEqual([`${finalBase}/stalker_portal/server/load.php`]);
  // the portal saw the MAC cookie on every call
  expect(portal.requests.every((r) => String(r.headers.cookie).includes(encodeURIComponent(MOCK_MAC)))).toBe(true);
});
