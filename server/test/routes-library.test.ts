import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { imageOriginsCache, SEASONS_CACHE_MAX, seasonsCache } from '../src/routes/library.ts';
import { sql } from '../src/db.ts';
import { nowSec } from '../src/http.ts';
import { StalkerClient } from '../src/stalker.ts';
import { startSync } from '../src/sync.ts';
import { addPortal, closedPortUrl, startUpstream, waitSyncIdle } from './helpers/feat-util.ts';
import { defaultState, startMockPortal } from './helpers/mockPortal.ts';

const portal = await startMockPortal();
const app = await buildApp({ logger: false });
const upstream = await startUpstream((req, res) => {
  if (req.url === '/notype') {
    res.writeHead(200);
    return res.end('bytes');
  }
  res.writeHead(req.url === '/nobody' ? 204 : 500, { 'content-type': 'image/png' });
  res.end();
});
afterAll(async () => {
  await app.close();
  await upstream.close();
  await portal.close();
});
beforeEach(() => {
  Object.assign(portal.state, defaultState(portal.base));
  portal.calls.length = 0;
  portal.requests.length = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const get = (url: string) => app.inject({ method: 'GET', url });

// One fully synced portal shared by read-only tests.
const pid = addPortal(portal);
startSync(pid);
await waitSyncIdle(pid);

describe('live TV', () => {
  test('categories with channel counts', async () => {
    expect((await get(`/api/p/${pid}/live/categories`)).json()).toEqual([
      { id: '1', title: 'News', hidden: 0, censored: 0, count: 3 },
      { id: '2', title: 'Sports', hidden: 0, censored: 0, count: 3 },
    ]);
    expect((await get('/api/p/-1/live/categories')).json()).toEqual({ error: 'Invalid portal' });
  });

  test('channels: all (with now-playing), by group, hidden groups, favourites and recents', async () => {
    const p = addPortal(portal);
    startSync(p);
    await waitSyncIdle(p);
    sql.run("INSERT INTO channels (portal_id, id, name, genre_id) VALUES (?, 'x1', 'No genre', NULL)", [p]);

    const all = (await get(`/api/p/${p}/live/channels`)).json();
    expect(all.map((c: any) => c.id)).toEqual(['100', '101', '102', '103', '104', '105', 'x1']);
    expect(all[0]).toMatchObject({ id: '100', number: 1, name: 'Channel 1', logo: null, genre_id: '1', archive: 1, archive_hours: 72, now_title: 'Show 2 on Channel 1' });
    expect(all[0].now_stop - all[0].now_start).toBe(1800);
    expect(all[3]).toMatchObject({ now_title: null, now_start: null, now_stop: null });

    expect((await get(`/api/p/${p}/live/channels?category=2`)).json().map((c: any) => c.id)).toEqual(['101', '103', '105']);

    sql.run("UPDATE categories SET hidden = 1 WHERE portal_id = ? AND kind = 'live' AND id = '2'", [p]);
    expect((await get(`/api/p/${p}/live/channels?category=all`)).json().map((c: any) => c.id)).toEqual(['100', '102', '104', 'x1']);

    sql.run("INSERT INTO favorites (portal_id, kind, item_id, sort) VALUES (?, 'live', '103', 1), (?, 'live', '100', 2), (?, 'vod', '101', 0)", [p, p, p]);
    expect((await get(`/api/p/${p}/live/channels?category=fav`)).json().map((c: any) => c.id)).toEqual(['103', '100']);

    sql.run("INSERT INTO history (portal_id, kind, item_id, watched_at) VALUES (?, 'live', '104', 10), (?, 'live', '102', 20)", [p, p]);
    expect((await get(`/api/p/${p}/live/channels?category=recent`)).json().map((c: any) => c.id)).toEqual(['102', '104']);
  });

  test('channel EPG uses cached programs, else the portal short EPG (best-effort)', async () => {
    const cached = (await get(`/api/p/${pid}/live/channels/100/epg`)).json();
    expect(cached.map((r: any) => r.title)).toEqual(['Show 2 on Channel 1', 'Show 3 on Channel 1']);
    expect(cached[0]).toEqual({ start: expect.any(Number), stop: expect.any(Number), title: 'Show 2 on Channel 1', descr: 'Program description', program_id: '1002' });
    expect(portal.calls).not.toContain('itv.get_short_epg');

    const fetched = (await get(`/api/p/${pid}/live/channels/104/epg`)).json();
    expect(fetched.map((r: any) => r.title)).toEqual(['Short EPG now', 'Short EPG next']);
    expect(portal.requests.at(-1)!.query).toMatchObject({ action: 'get_short_epg', ch_id: '104', size: '10' });
    expect(sql.get("SELECT COUNT(*) AS n FROM epg WHERE portal_id = ? AND channel_id = '104'", [pid]).n).toBe(2);

    portal.state.fail['itv.get_short_epg'] = 'http500';
    expect((await get(`/api/p/${pid}/live/channels/105/epg`)).json()).toEqual([]);
  });

  test('guide grid groups programs by channel within a window', async () => {
    expect((await get(`/api/p/${pid}/epg`)).json()).toEqual({});
    expect((await get(`/api/p/${pid}/epg?channels=,`)).json()).toEqual({});

    const grid = (await get(`/api/p/${pid}/epg?channels=100,101,999`)).json();
    expect(Object.keys(grid).sort()).toEqual(['100', '101']);
    expect(grid['100']).toHaveLength(4);
    expect(grid['100'][0]).toMatchObject({ channel_id: '100', title: 'Show 0 on Channel 1' });

    const now = nowSec();
    const windowed = (await get(`/api/p/${pid}/epg?channels=100&from=${now}&to=${now + 1}`)).json();
    expect(windowed['100'].map((r: any) => r.title)).toEqual(['Show 2 on Channel 1']);
  });
});

describe('movies & series', () => {
  test('categories, and unknown kinds are 404', async () => {
    expect((await get(`/api/p/${pid}/vod/categories`)).json()).toEqual([
      { id: '*', title: 'All', hidden: 0, censored: 0, count: null, synced_at: null },
      { id: '10', title: 'Action', hidden: 0, censored: 0, count: null, synced_at: null },
    ]);
    expect((await get(`/api/p/${pid}/series/categories`)).json().map((c: any) => c.id)).toEqual(['20']);
    const bad = await get(`/api/p/${pid}/music/categories`);
    expect(bad.statusCode).toBe(404);
    expect(bad.json()).toEqual({ error: 'Not found' });
  });

  test('category items: lazy sync, paging, search, totals', async () => {
    const p = addPortal(portal);
    startSync(p);
    await waitSyncIdle(p);

    const first = (await get(`/api/p/${p}/vod/items?category=10&limit=1000`)).json();
    expect(first.complete).toBe(true);
    expect(first.total).toBe(30);
    expect(first.items).toHaveLength(30);
    expect(first.items[0]).toEqual({
      id: '5000',
      category_id: '10',
      name: 'Movie 1',
      o_name: null,
      year: '2024',
      rating: '7.1',
      poster: `${portal.base}/poster/0.jpg`,
      duration: '95',
      genres: 'Drama',
      extra: '{}',
    });

    const page = (await get(`/api/p/${p}/vod/items?category=10&offset=-5&limit=0`)).json();
    expect(page.items).toHaveLength(30);
    expect(page.items[0].id).toBe('5000');
    const page2 = (await get(`/api/p/${p}/vod/items?category=10&offset=25&limit=abc`)).json();
    expect(page2.items.map((i: any) => i.id)).toEqual(['5025', '5026', '5027', '5028', '5029']);
    const small = (await get(`/api/p/${p}/vod/items?category=10&offset=2&limit=3`)).json();
    expect(small).toEqual({ items: expect.any(Array), total: 30, complete: true });
    expect(small.items.map((i: any) => i.id)).toEqual(['5002', '5003', '5004']);

    const searched = (await get(`/api/p/${p}/vod/items?category=10&q=%20Movie%202%20&limit=5`)).json();
    expect(searched.total).toBe(11);
    expect(searched.items.map((i: any) => i.name)).toEqual(['Movie 2', 'Movie 20', 'Movie 21', 'Movie 22', 'Movie 23']);

    // Only one portal list fetch happened for the category.
    expect(portal.calls.filter((c) => c === 'vod.get_ordered_list')).toHaveLength(3);
  });

  test('category items: count falls back to rows when item_count is unknown; errors', async () => {
    const p = addPortal(portal);
    sql.run("INSERT INTO categories (portal_id, kind, id, title, synced_at) VALUES (?, 'series', 'c', 'C', ?)", [p, nowSec()]);
    sql.run("INSERT INTO vod_items (portal_id, kind, category_id, id, name) VALUES (?, 'series', 'c', 'a', 'A'), (?, 'series', 'c', 'b', 'B')", [p, p]);
    expect((await get(`/api/p/${p}/series/items?category=c`)).json()).toMatchObject({ total: 2, complete: true });

    const missing = await get(`/api/p/${p}/series/items?category=nope`);
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: 'Category not found' });

    sql.run("INSERT INTO categories (portal_id, kind, id, title) VALUES (?, 'vod', 'broken', 'B')", [p]);
    portal.state.fail['vod.get_ordered_list'] = 'http500';
    const broken = await get(`/api/p/${p}/vod/items?category=broken`);
    expect(broken.statusCode).toBe(502);
    expect(broken.json()).toEqual({ error: 'Portal responded HTTP 500' });

    const neither = await get(`/api/p/${p}/vod/items`);
    expect(neither.statusCode).toBe(400);
    expect(neither.json()).toEqual({ error: 'category or q is required' });
    expect((await get(`/api/p/${p}/vod/items?q=%20%20`)).statusCode).toBe(400);
  });

  test('search without category merges portal search results into local results', async () => {
    const p = addPortal(portal);
    sql.run("INSERT INTO vod_items (portal_id, kind, category_id, id, name, search) VALUES (?, 'vod', 'x', 'local1', 'movie 2 local', ' movie 2 local ')", [p]);
    const res = (await get(`/api/p/${p}/vod/items?q=Movie 2&limit=4`)).json();
    expect(res.total).toBeNull();
    expect(res.complete).toBe(true);
    expect(res.items.map((i: any) => i.name)).toEqual(['Movie 2', 'Movie 20', 'Movie 21', 'Movie 22']);
    expect(portal.requests.find((r) => r.query.search)!.query).toMatchObject({ type: 'vod', search: 'Movie 2', category: '*' });
    expect(sql.get("SELECT COUNT(*) AS n FROM vod_items WHERE portal_id = ? AND category_id = '__search'", [p]).n).toBe(11);

    // Portal search failing → local results only; items without ids are skipped.
    portal.state.fail['vod.get_ordered_list'] = 'http500';
    expect((await get(`/api/p/${p}/vod/items?q=local`)).json().items.map((i: any) => i.id)).toEqual(['local1']);
    portal.state.responses['series.get_ordered_list'] = { total_items: 2, max_page_items: 10, data: [{ name: 'no id' }, { id: 's9', name: 'Findable' }] };
    expect((await get(`/api/p/${p}/series/items?q=find`)).json().items.map((i: any) => i.id)).toEqual(['s9']);
  });

  test('item details hide the cmd', async () => {
    const res = (await get(`/api/p/${pid}/vod/items/5000`)).json();
    // Not synced on this portal yet → 404 until the category loads.
    expect(res).toEqual({ error: 'Item not found' });
    await get(`/api/p/${pid}/vod/items?category=10&limit=200`);
    const item = (await get(`/api/p/${pid}/vod/items/5000`)).json();
    expect(item).toMatchObject({ id: '5000', name: 'Movie 1', description: 'A movie.', kind: 'vod', category_id: '10' });
    expect(item).not.toHaveProperty('cmd');
    expect((await get(`/api/p/${pid}/series/items/5000`)).statusCode).toBe(404);
  });
});

describe('seasons', () => {
  const p = addPortal(portal);
  const addItem = (kind: string, id: string, extra: unknown, cmd = 'itemcmd') =>
    sql.run("INSERT INTO vod_items (portal_id, kind, category_id, id, name, cmd, extra) VALUES (?, ?, 'c', ?, ?, ?, ?)", [
      p,
      kind,
      id,
      `Item ${id}`,
      cmd,
      extra === null ? null : JSON.stringify(extra),
    ]);
  addItem('vod', 'withEps', { series: [1, 2] }, 'movcmd');
  addItem('vod', 'plain', {});
  addItem('vod', 'nullextra', null);
  addItem('vod', 'vodSeries', { isSeries: true });
  addItem('series', '9001:9001', {});
  addItem('series', 'noarr', {});

  test('404 for unknown items', async () => {
    const res = await get(`/api/p/${p}/series/items/nope/seasons`);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'Item not found' });
  });

  test('vod items: inline episode list, or none', async () => {
    expect((await get(`/api/p/${p}/vod/items/withEps/seasons`)).json()).toEqual([
      {
        id: '1',
        name: 'Season 1',
        episodes: [
          { num: 1, name: 'Episode 1', cmd: 'movcmd' },
          { num: 2, name: 'Episode 2', cmd: 'movcmd' },
        ],
      },
    ]);
    expect((await get(`/api/p/${p}/vod/items/plain/seasons`)).json()).toEqual([]);
    expect((await get(`/api/p/${p}/vod/items/nullextra/seasons`)).json()).toEqual([]);
    expect(portal.calls).toEqual([]);
  });

  test('series: seasons from the portal, cached for 30 minutes', async () => {
    const expected = [
      {
        id: '9001:1',
        name: 'Season 1',
        episodes: [1, 2, 3].map((n) => ({ num: n, name: `Episode ${n}`, cmd: 'season1cmd' })),
      },
      { id: '9001:2', name: 'Season 2', episodes: [1, 2].map((n) => ({ num: n, name: `Episode ${n}`, cmd: 'season2cmd' })) },
    ];
    expect((await get(`/api/p/${p}/series/items/9001:9001/seasons`)).json()).toEqual(expected);
    const n = portal.calls.length;
    expect(n).toBeGreaterThan(0);
    expect((await get(`/api/p/${p}/series/items/9001:9001/seasons`)).json()).toEqual(expected);
    expect(portal.calls.length).toBe(n);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 31 * 60_000);
    portal.state.seasons = [{ id: '9001:1', name: 'Only', series: [7], cmd: 'c7' }];
    expect((await get(`/api/p/${p}/series/items/9001:9001/seasons`)).json()).toEqual([
      { id: '9001:1', name: 'Only', episodes: [{ num: 7, name: 'Episode 7', cmd: 'c7' }] },
    ]);
  });

  test('series: seasons cache is bounded (oldest entry evicted)', async () => {
    seasonsCache.clear();
    for (let i = 0; i < SEASONS_CACHE_MAX; i++) seasonsCache.set(`filler-${i}`, { at: Date.now(), data: [] });
    await get(`/api/p/${p}/series/items/9001:9001/seasons`);
    expect(seasonsCache.size).toBe(SEASONS_CACHE_MAX);
    expect(seasonsCache.has('filler-0')).toBe(false);
    expect(seasonsCache.has(`${p}|series|9001:9001`)).toBe(true);
    seasonsCache.clear();
  });

  test('series: per-season episode lookup when seasons carry no list', async () => {
    portal.state.seasons = [{ id: 'noarr:1', name: 'S1', cmd: 'x' }, { id: 'noarr:2', series: [] }];
    const eps = vi.spyOn(StalkerClient.prototype, 'seasonEpisodes');
    // Out of order on purpose (portals often list newest first); one has_files-style episode has an id but no cmd.
    eps.mockResolvedValueOnce([{ episode: '5', cmd: 'ep5' }, { series_number: 1, name: 'Pilot', cmd: 'ep1' }, { cmd: 'ep3' }, { id: 77, series_number: 4 }]);
    eps.mockRejectedValueOnce(new Error('nope'));
    expect((await get(`/api/p/${p}/series/items/noarr/seasons`)).json()).toEqual([
      {
        id: 'noarr:1',
        name: 'S1',
        episodes: [
          { num: 1, name: 'Pilot', cmd: 'ep1', id: '' },
          { num: 3, name: 'Episode 3', cmd: 'ep3', id: '' },
          { num: 4, name: 'Episode 4', cmd: '', id: '77' },
          { num: 5, name: 'Episode 5', cmd: 'ep5', id: '' },
        ],
      },
      { id: 'noarr:2', name: 'Season 2', episodes: [] },
    ]);
    expect(eps.mock.calls).toEqual([
      ['series', 'noarr', 'noarr:1'],
      ['series', 'noarr', 'noarr:2'],
    ]);
  });

  test('vod items flagged as series use the portal season lookup (real mock episodes)', async () => {
    portal.state.responses['vod.get_ordered_list'] = (q: Record<string, string>) =>
      q.season_id === '0'
        ? { total_items: 1, max_page_items: 10, data: [{ id: 'vs:1' }] }
        : { total_items: 2, max_page_items: 10, data: [{ id: 'e1', name: 'Pilot', series_number: 1, cmd: 'ep1cmd' }, { id: 'e2', cmd: 'ep2cmd' }] };
    expect((await get(`/api/p/${p}/vod/items/vodSeries/seasons`)).json()).toEqual([
      {
        id: 'vs:1',
        name: 'Season 1',
        episodes: [
          { num: 1, name: 'Pilot', cmd: 'ep1cmd', id: 'e1' },
          { num: 2, name: 'Episode 2', cmd: 'ep2cmd', id: 'e2' },
        ],
      },
    ]);
    const q = portal.requests.filter((r) => r.query.movie_id).map((r) => [r.query.type, r.query.movie_id, r.query.season_id]);
    expect(q).toEqual([
      ['vod', 'vodSeries', '0'],
      ['vod', 'vodSeries', 'vs:1'],
    ]);
  });

  test('portal errors fetching seasons are surfaced', async () => {
    addItem('series', 'failing', {});
    portal.state.fail['series.get_ordered_list'] = 'http500';
    const res = await get(`/api/p/${p}/series/items/failing/seasons`);
    expect(res.statusCode).toBe(502);
  });
});

describe('global search', () => {
  test('short queries return nothing', async () => {
    expect((await get(`/api/p/${pid}/search?q=%20a%20`)).json()).toEqual({ live: [], vod: [], series: [] });
    expect((await get(`/api/p/${pid}/search`)).json()).toEqual({ live: [], vod: [], series: [] });
    expect(portal.calls).toEqual([]);
  });

  test('searches channels locally and VOD/series via the portal', async () => {
    const res = (await get(`/api/p/${pid}/search?q=channel 1`)).json();
    expect(res.live.map((c: any) => c.id)).toEqual(['100']);
    expect(res.live[0].now_title).toBe('Show 2 on Channel 1');
    expect(res.vod).toEqual([]);
    expect(res.series).toEqual([]);

    const shows = (await get(`/api/p/${pid}/search?q=show`)).json();
    expect(shows.series.map((s: any) => s.id)).toEqual(['9001:9001']);
    expect(shows.series[0].poster).toBe(`${portal.base}/poster/s.jpg`);
    expect(portal.calls.filter((c) => c.endsWith('get_ordered_list')).sort()).toEqual(['series.get_ordered_list', 'vod.get_ordered_list', 'series.get_ordered_list', 'vod.get_ordered_list'].sort());
  });

  test('a deleted portal still answers search from (empty) local data', async () => {
    const res = (await get('/api/p/424242/search?q=movie')).json();
    expect(res).toEqual({ live: [], vod: [], series: [] });
  });
});

describe('image proxy', () => {
  // Hosts of stored logos/posters are allowed too (the portal's own host always is).
  let closed = '';
  beforeAll(async () => {
    closed = await closedPortUrl();
    sql.run("INSERT INTO channels (portal_id, id, name, logo) VALUES (?, 'imgch', 'Img', ?), (?, 'imgch2', 'Img2', ?), (?, 'imgch3', 'Img3', 'http://bare-host')", [
      pid,
      `${upstream.base}/logos/a.png`,
      pid,
      `${closed}/x.png`,
      pid,
    ]);
    imageOriginsCache.at = 0;
  });

  test('only hosts the portals use: others are refused (no fetching LAN addresses)', async () => {
    const res = await get(`/api/img?u=${encodeURIComponent('http://192.168.1.1/admin.png')}`);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: 'Not an image host used by your portals' });
  });

  test('a host added by a sync is found after a reload (at most every 30 s), and the list expires', async () => {
    const real = Date.now;
    const url = `/api/img?u=${encodeURIComponent('http://new-cdn.example/p.png')}`;
    expect((await get(url)).statusCode).toBe(403);
    sql.run("INSERT INTO vod_items (portal_id, kind, category_id, id, name, poster) VALUES (?, 'vod', 'img', 'imgv', 'Img', 'http://new-cdn.example/p.png')", [pid]);
    expect((await get(url)).statusCode).toBe(403); // cached
    Date.now = () => real() + 31_000;
    try {
      expect((await get(url)).statusCode).toBe(404); // allowed now (the host doesn't exist)
      Date.now = () => real() + imageOriginsCache.ttlMs + 60_000;
      expect((await get(url)).statusCode).toBe(404); // reloaded after expiry, still allowed
    } finally {
      Date.now = real;
    }
  });

  test('proxies images with caching headers', async () => {
    const res = await get(`/api/img?u=${encodeURIComponent(`${portal.base}/logo/1.png`)}`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['cache-control']).toBe('public, max-age=86400');
    expect(res.body).toBe('PNGDATA');
  });

  test('rejects bad, missing, empty and non-image upstreams', async () => {
    const cases: [string, number, string][] = [
      ['', 400, 'Invalid url'],
      ['ftp://x/y.png', 400, 'Invalid url'],
      [`${upstream.base}/elsewhere.png`.replace('127.0.0.1', 'localhost'), 403, 'Not an image host used by your portals'],
      [`${portal.base}/notimage`, 415, 'Not an image'],
      [`${upstream.base}/notype`, 415, 'Not an image'],
      [`${portal.base}/nothing-here`, 404, 'Image not available'],
      [`${upstream.base}/nobody`, 404, 'Image not available'],
      [`${closed}/x.png`, 404, 'Image not available'],
    ];
    expect((await get('/api/img')).json()).toEqual({ error: 'Invalid url' });
    for (const [u, code, error] of cases) {
      const res = await get(`/api/img?u=${encodeURIComponent(u)}`);
      expect(res.statusCode, u).toBe(code);
      expect(res.json()).toEqual({ error });
    }
  });
});
