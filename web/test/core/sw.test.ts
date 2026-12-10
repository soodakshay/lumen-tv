// public/sw.js runs in the service worker scope; load it with a fake `self`, `caches` and `fetch`.
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, expect, test, vi } from 'vitest';

const code = fs.readFileSync(path.resolve(import.meta.dirname, '../../public/sw.js'), 'utf8');
const ORIGIN = 'https://lumen.example';

class FakeCache {
  store = new Map<string, Response>();
  key = (r: RequestInfo | URL) => new URL(typeof r === 'string' ? r : r instanceof URL ? r.href : r.url, ORIGIN).pathname;
  async addAll(urls: string[]) {
    for (const u of urls) this.store.set(u, new Response(`cached ${u}`));
  }
  async put(r: RequestInfo, res: Response) {
    this.store.set(this.key(r), res);
  }
  async match(r: RequestInfo) {
    return this.store.get(this.key(r))?.clone();
  }
  async keys() {
    return [...this.store.keys()].map((k) => new Request(ORIGIN + k));
  }
  async delete(r: Request) {
    return this.store.delete(this.key(r));
  }
}

let listeners: Record<string, (e: any) => void>;
let cache: FakeCache;
let net: ReturnType<typeof vi.fn>;
let deleted: string[];
const self_ = { skipWaiting: vi.fn(), clients: { claim: vi.fn(async () => {}) }, location: { origin: ORIGIN }, addEventListener: (t: string, f: any) => (listeners[t] = f) };

beforeEach(() => {
  background = [];
  listeners = {};
  cache = new FakeCache();
  deleted = [];
  net = vi.fn();
  const caches = {
    open: async () => cache,
    keys: async () => ['lumen-shell-v1', 'lumen-shell-v2'],
    delete: async (k: string) => deleted.push(k),
    match: (r: Request) => cache.match(r),
  };
  new Function('self', 'caches', 'fetch', code)(self_, caches, net);
});

/** Dispatches a fetch event; returns the response promise, or null when the SW lets it through. */
let background: Promise<unknown>[] = [];
function fetchEvent(url: string, init: { method?: string; mode?: string } = {}) {
  let responded: Promise<Response> | null = null;
  listeners.fetch({
    request: { url: new URL(url, ORIGIN).href, method: init.method ?? 'GET', mode: init.mode ?? 'cors' },
    respondWith: (p: Promise<Response>) => (responded = p),
    waitUntil: (p: Promise<unknown>) => background.push(p),
  });
  return responded as Promise<Response> | null;
}
const list = (files: string[]) => new Response(JSON.stringify(files), { status: 200 });
/** fetch mock: the asset list, then pages/files by path. */
function network(routes: Record<string, () => Response | Promise<Response>>) {
  net.mockImplementation(async (r: any) => {
    const path = new URL(typeof r === 'string' ? r : r.url, ORIGIN).pathname;
    const f = routes[path];
    if (!f) throw new TypeError('offline');
    return f();
  });
}

test('install caches the shell and every build file; activate drops old caches', async () => {
  network({ '/asset-list.json': () => list(['/assets/a.js', '/assets/b.css']) });
  const waits: Promise<unknown>[] = [];
  listeners.install({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
  listeners.activate({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
  await Promise.all(waits);
  expect(self_.skipWaiting).toHaveBeenCalled();
  expect([...cache.store.keys()]).toEqual(['/', '/manifest.webmanifest', '/icon-192.png', '/apple-touch-icon.png', '/assets/a.js', '/assets/b.css']);
  expect(net).toHaveBeenCalledWith('/asset-list.json', { cache: 'no-store' });
  expect(deleted).toEqual(['lumen-shell-v1']);
  expect(self_.clients.claim).toHaveBeenCalled();
});

test('install survives a failed precache', async () => {
  cache.addAll = () => Promise.reject(new Error('offline'));
  let wait!: Promise<unknown>;
  listeners.install({ waitUntil: (p: Promise<unknown>) => (wait = p) });
  await expect(wait).resolves.toBeUndefined();
});

test('API, streams, other origins and non-GET requests go straight to the network', () => {
  expect(fetchEvent('/api/downloads')).toBeNull();
  expect(fetchEvent('/stream/s1/index.m3u8')).toBeNull();
  expect(fetchEvent('https://cdn.example/x.js')).toBeNull();
  expect(fetchEvent('/api/x', { method: 'POST' })).toBeNull();
  expect(fetchEvent('/', { method: 'POST' })).toBeNull();
});

test('pages: a fresh copy refreshes the saved app and its files (dropping old builds)', async () => {
  cache.store.set('/assets/old-1.js', new Response('old'));
  cache.store.set('/assets/app-2.js', new Response('app'));
  cache.store.set('/manifest.webmanifest', new Response('m'));
  network({ '/movies': () => new Response('<new page>', { status: 200 }), '/asset-list.json': () => list(['/assets/app-2.js', '/assets/lazy-3.js']) });
  const res = await fetchEvent('/movies', { mode: 'navigate' })!;
  expect(await res.text()).toBe('<new page>');
  await Promise.all(background);
  expect([...cache.store.keys()].sort()).toEqual(['/', '/assets/app-2.js', '/assets/lazy-3.js', '/manifest.webmanifest']);
  expect(await cache.store.get('/assets/app-2.js')!.text()).toBe('app'); // kept, not fetched again
  expect(await cache.store.get('/')!.text()).toBe('<new page>');
});

test('pages: a missing asset list changes nothing, and a failed refresh is ignored', async () => {
  cache.store.set('/assets/a.js', new Response('a'));
  network({ '/': () => new Response('page'), '/asset-list.json': () => new Response('no', { status: 404 }) });
  await fetchEvent('/', { mode: 'navigate' })!;
  await Promise.all(background);
  expect(cache.store.has('/assets/a.js')).toBe(true);
  network({ '/': () => new Response('page') }); // the list request fails
  await fetchEvent('/', { mode: 'navigate' })!;
  await expect(Promise.all(background)).resolves.toBeDefined();
});

test('pages: the saved app when offline, on a server error page, or when the server is slow', async () => {
  cache.store.set('/', new Response('saved'));
  network({});
  expect(await (await fetchEvent('/downloads', { mode: 'navigate' })!).text()).toBe('saved');
  network({ '/live': () => new Response('Bad gateway', { status: 502 }) });
  expect(await (await fetchEvent('/live', { mode: 'navigate' })!).text()).toBe('saved');
  expect(await (await cache.match(new Request(`${ORIGIN}/`)))!.text()).toBe('saved'); // error pages aren't kept

  vi.useFakeTimers();
  try {
    net.mockImplementation(() => new Promise(() => {})); // never answers
    const res = fetchEvent('/live', { mode: 'navigate' })!;
    await vi.advanceTimersByTimeAsync(3000);
    expect(await (await res).text()).toBe('saved');
  } finally {
    vi.useRealTimers();
  }
});

test('pages: with nothing saved yet, the network answer (or error) as is', async () => {
  network({ '/live': () => new Response('Bad gateway', { status: 502 }) });
  expect((await fetchEvent('/live', { mode: 'navigate' })!).status).toBe(502);
  network({});
  await expect(fetchEvent('/live', { mode: 'navigate' })!).rejects.toThrow('offline');
});

test('hashed assets: cache first, fetched and kept on a miss', async () => {
  cache.store.set('/assets/a.js', new Response('cached a'));
  expect(await (await fetchEvent('/assets/a.js')!).text()).toBe('cached a');
  expect(net).not.toHaveBeenCalled();
  net.mockResolvedValueOnce(new Response('fresh b'));
  expect(await (await fetchEvent('/assets/b.js')!).text()).toBe('fresh b');
  expect(cache.store.has('/assets/b.js')).toBe(true);
  net.mockResolvedValueOnce(new Response('gone', { status: 404 }));
  expect((await fetchEvent('/assets/c.js')!).status).toBe(404);
  expect(cache.store.has('/assets/c.js')).toBe(false);
});

test('other files: network, falling back to the cache', async () => {
  net.mockResolvedValueOnce(new Response('icon'));
  expect(await (await fetchEvent('/icon-192.png')!).text()).toBe('icon');
  cache.store.set('/manifest.webmanifest', new Response('cached manifest'));
  net.mockRejectedValueOnce(new TypeError('offline'));
  expect(await (await fetchEvent('/manifest.webmanifest')!).text()).toBe('cached manifest');
  net.mockRejectedValueOnce(new TypeError('offline'));
  await expect(fetchEvent('/nothing.png')!).rejects.toThrow('offline');
});
