// Lumen service worker: keeps the app shell (index.html + hashed assets) so the app opens with no
// connection and can play videos saved on the device. API, streams and downloads always go to the network.
const CACHE = 'lumen-shell-v2';
const SHELL = ['/', '/manifest.webmanifest', '/icon-192.png', '/apple-touch-icon.png'];
/** Written by the build (vite.config.ts): every file under /assets. */
const ASSET_LIST = '/asset-list.json';
/** How long a page load waits for the server before showing the saved app. */
const PAGE_TIMEOUT_MS = 3000;

/**
 * Keeps every file of the current build in the cache (so the app starts with no connection, even
 * when iOS has emptied its normal browser cache) and drops files from older builds.
 */
async function syncAssets(cache) {
  const res = await fetch(ASSET_LIST, { cache: 'no-store' });
  if (!res.ok) return;
  const list = await res.json();
  const keep = new Set(list);
  const have = new Set();
  for (const req of await cache.keys()) {
    const path = new URL(req.url).pathname;
    if (!path.startsWith('/assets/')) continue;
    if (keep.has(path)) have.add(path);
    else await cache.delete(req);
  }
  await cache.addAll(list.filter((p) => !have.has(p)));
}

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches
      .open(CACHE)
      .then(async (c) => {
        await c.addAll(SHELL);
        await syncAssets(c);
      })
      .catch(() => {}),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

/**
 * Pages: the server's fresh copy when it answers quickly, otherwise the saved app (no connection,
 * server down or an error page, or no answer within PAGE_TIMEOUT_MS).
 */
async function page(event) {
  const cache = await caches.open(CACHE);
  const network = fetch(event.request).then(async (res) => {
    if (res.ok) {
      await cache.put('/', res.clone());
      event.waitUntil(syncAssets(cache).catch(() => {}));
    }
    return res;
  });
  const cached = await cache.match('/');
  if (!cached) return network;
  const fresh = network.then((res) => (res.ok ? res : cached)).catch(() => cached);
  const late = new Promise((resolve) => setTimeout(() => resolve(cached), PAGE_TIMEOUT_MS));
  return Promise.race([fresh, late]);
}

async function asset(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const res = await fetch(request);
  if (res.ok) await cache.put(request, res.clone());
  return res;
}

async function other(request) {
  try {
    return await fetch(request);
  } catch (err) {
    const cached = await caches.match(request);
    if (cached) return cached;
    throw err;
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (/^\/(api|stream)\//.test(url.pathname)) return;
  if (req.mode === 'navigate') event.respondWith(page(event));
  else if (url.pathname.startsWith('/assets/')) event.respondWith(asset(req));
  else event.respondWith(other(req));
});
