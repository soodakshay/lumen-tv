import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { getSetting, setSetting, sql } from '../src/db.ts';
import { HttpError, nowSec } from '../src/http.ts';
import { StalkerClient } from '../src/stalker.ts';
import {
  ensureCategory,
  getSyncState,
  saveEpg,
  schedulerTick,
  startScheduler,
  startSync,
  syncEpg,
  vodRow,
  waitForCategory,
} from '../src/sync.ts';
import { addPortal, closedPortUrl, waitFor, waitSyncIdle } from './helpers/feat-util.ts';
import { defaultState, startMockPortal } from './helpers/mockPortal.ts';

const portal = await startMockPortal();
const assetBase = `${portal.base}/stalker_portal/`;
afterAll(() => portal.close());

beforeEach(() => {
  Object.assign(portal.state, defaultState(portal.base));
  portal.calls.length = 0;
  portal.requests.length = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const portalRow = (id: number) => sql.get('SELECT * FROM portals WHERE id = ?', [id]);
const cats = (id: number, kind: string) => sql.all('SELECT id, title, sort, censored, hidden FROM categories WHERE portal_id = ? AND kind = ? ORDER BY sort', [id, kind]);
const vodCount = (id: number, kind: string, cat: string) =>
  sql.get<{ n: number }>('SELECT COUNT(*) AS n FROM vod_items WHERE portal_id = ? AND kind = ? AND category_id = ?', [id, kind, cat])!.n;

async function syncNow(id: number, opts?: { full?: boolean }) {
  startSync(id, opts);
  await waitSyncIdle(id);
  return getSyncState(id);
}

describe('getSyncState / startSync', () => {
  test('unknown portal reports idle', () => {
    expect(getSyncState(98765)).toEqual({ running: false, stage: 'idle', progress: null, error: null, startedAt: null, finishedAt: null });
  });

  test('full live sync stores account expiry, groups, channels, EPG and VOD categories', async () => {
    const id = addPortal(portal);
    sql.run("INSERT INTO categories (portal_id, kind, id, title) VALUES (?, 'live', 'stale', 'Old group')", [id]);
    const first = startSync(id);
    expect(first).toMatchObject({ running: true, stage: 'Connecting', error: null, finishedAt: null });
    expect(typeof first.startedAt).toBe('number');
    // A second request while running returns the same in-flight state.
    expect(startSync(id)).toBe(first);
    await waitSyncIdle(id);

    const st = getSyncState(id);
    expect(st).toMatchObject({ running: false, stage: 'done', progress: null, error: null });
    expect(st.finishedAt).toBeGreaterThanOrEqual(st.startedAt!);

    const p = portalRow(id);
    expect(p.expiry).toBe('2027-01-31');
    expect(p.last_sync_at).toBeGreaterThan(0);
    expect(p.last_epg_at).toBeGreaterThan(0);

    expect(cats(id, 'live')).toEqual([
      { id: '1', title: 'News', sort: 0, censored: 0, hidden: 0 },
      { id: '2', title: 'Sports', sort: 1, censored: 0, hidden: 0 },
    ]);
    expect(cats(id, 'vod').map((c) => c.id)).toEqual(['*', '10']);
    expect(cats(id, 'series').map((c) => c.id)).toEqual(['20']);

    const chans = sql.all('SELECT * FROM channels WHERE portal_id = ? ORDER BY number', [id]);
    expect(chans).toHaveLength(6);
    expect(chans.map((c) => c.logo)).toEqual([
      null,
      `${portal.base}/logo/1.png`,
      `${portal.base}/stalker_portal/misc/logos/320/102.png`,
      `${assetBase}misc/logos/320/103.png`,
      `${assetBase}misc/logos/320/103.png`,
      `${assetBase}misc/logos/320/103.png`,
    ]);
    expect(chans[0]).toMatchObject({ id: '100', number: 1, name: 'Channel 1', cmd: 'ffmpeg http://localhost/ch/100', genre_id: '1', archive: 1, archive_hours: 72, censored: 0, xmltv_id: null });
    expect(chans[3]).toMatchObject({ archive: 0, archive_hours: null });

    expect(sql.get('SELECT COUNT(*) AS n FROM epg WHERE portal_id = ?', [id]).n).toBe(12);
    // Movie lists are not fetched by a normal sync.
    expect(portal.calls).not.toContain('vod.get_ordered_list');
  });

  test('odd channel / group / category payloads are normalised', async () => {
    portal.state.genres = [null, { id: '*', title: 'All' }, { title: 'no id' }, { id: 3, name: 'ByName' }, { id: 4 }, { id: 5, title: 'Adult', censored: '1' }];
    portal.state.channels = [
      null,
      { name: 'no id' },
      { id: 7, cmds: [{ url: 'http://x/7' }], enable_tv_archive: 1, logo: 'rel/path.jpg', tv_genre_id: 3 },
      { id: 8, logo: 123, number: 'abc', cmd: '' },
      { id: 9, logo: '//[bad', censored: '1', xmltv_id: 'x9', tv_archive_duration: '24' },
      { id: 10, logo: '   ', cmds: [] },
      { id: 11, logo: 'HTTPS://cdn.example/x.png', name: 'Eleven' },
    ];
    portal.state.responses['itv.get_epg_info'] = { data: [] };
    portal.state.responses['series.get_categories'] = [null, { name: 'no id' }, { id: '21', name: 'S' }];
    const id = addPortal(portal);
    const st = await syncNow(id);
    expect(st.stage).toBe('done');

    expect(cats(id, 'live')).toEqual([
      { id: '3', title: 'ByName', sort: 0, censored: 0, hidden: 0 },
      { id: '4', title: '4', sort: 1, censored: 0, hidden: 0 },
      { id: '5', title: 'Adult', sort: 2, censored: 1, hidden: 0 },
    ]);
    expect(cats(id, 'series')).toEqual([{ id: '21', title: 'S', sort: 0, censored: 0, hidden: 0 }]);

    const ch = Object.fromEntries(sql.all('SELECT * FROM channels WHERE portal_id = ?', [id]).map((c) => [c.id, c]));
    expect(Object.keys(ch).sort()).toEqual(['10', '11', '7', '8', '9']);
    expect(ch['7']).toMatchObject({ name: 'Channel 7', cmd: 'http://x/7', archive: 1, logo: `${assetBase}rel/path.jpg`, genre_id: '3', number: null });
    expect(ch['8']).toMatchObject({ logo: null, number: null, cmd: null });
    expect(ch['9']).toMatchObject({ logo: null, censored: 1, xmltv_id: 'x9', archive_hours: 24, archive: 0 });
    expect(ch['10']).toMatchObject({ logo: null, cmd: null });
    expect(ch['11']).toMatchObject({ logo: 'HTTPS://cdn.example/x.png', name: 'Eleven' });
  });

  test.each([
    ['phone', { phone: 'P' }, 'P'],
    ['end_date', { end_date: 'E' }, 'E'],
    ['expire_billing_date', { expire_billing_date: 'B' }, 'B'],
    ['tariff_expired_date', { tariff_expired_date: 'T' }, 'T'],
    ['empty info', {}, null],
    ['empty string', { phone: '' }, null],
  ])('account expiry from %s', async (_label, info, expected) => {
    portal.state.accountInfo = info;
    const id = addPortal(portal);
    await syncNow(id);
    expect(portalRow(id).expiry).toBe(expected);
  });

  test('account info failure leaves expiry unset', async () => {
    portal.state.fail['account_info.get_main_info'] = 'http500';
    const id = addPortal(portal);
    expect((await syncNow(id)).stage).toBe('done');
    expect(portalRow(id).expiry).toBeNull();
  });

  test('EPG and VOD category failures are logged but do not fail the sync', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    portal.state.fail['itv.get_epg_info'] = 'http500';
    portal.state.fail['vod.get_categories'] = 'http500';
    const id = addPortal(portal);
    const st = await syncNow(id);
    expect(st).toMatchObject({ stage: 'done', error: null });
    expect(warn).toHaveBeenCalledWith(`[sync ${id}] EPG failed: Portal responded HTTP 500`);
    expect(warn).toHaveBeenCalledWith(`[sync ${id}] vod categories failed: Portal responded HTTP 500`);
    expect(cats(id, 'vod')).toEqual([]);
    expect(cats(id, 'series').map((c) => c.id)).toEqual(['20']);
    expect(portalRow(id).last_sync_at).toBeGreaterThan(0);
  });

  test('authentication failure marks the sync failed', async () => {
    portal.state.fail['stb.get_profile'] = 'http500';
    const id = addPortal(portal);
    const st = await syncNow(id);
    expect(st).toMatchObject({ running: false, stage: 'failed', error: 'Portal responded HTTP 500', progress: null });
    expect(portalRow(id).last_sync_at).toBeNull();
  });

  test('non-Error rejections are stringified', async () => {
    const auth = vi.spyOn(StalkerClient.prototype, 'authenticate');
    auth.mockRejectedValueOnce('plain failure');
    const a = addPortal(portal);
    expect((await syncNow(a)).error).toBe('plain failure');
    auth.mockRejectedValueOnce(null);
    const b = addPortal(portal);
    expect((await syncNow(b)).error).toBe('null');
  });

  test('full sync pulls every visible movie/series category', async () => {
    const id = addPortal(portal);
    // Pre-existing hidden category keeps its hidden flag through the category upsert and is skipped.
    sql.run("INSERT INTO categories (portal_id, kind, id, title, hidden) VALUES (?, 'vod', '10', 'Action', 1)", [id]);
    const st = await syncNow(id, { full: true });
    expect(st).toMatchObject({ stage: 'done', error: null, progress: null });
    expect(vodCount(id, 'vod', '10')).toBe(0);
    expect(vodCount(id, 'series', '20')).toBe(1);
    const series = sql.get("SELECT * FROM categories WHERE portal_id = ? AND kind = 'series' AND id = '20'", [id]);
    expect(series.item_count).toBe(1);
    expect(series.synced_at).toBeGreaterThan(0);

    sql.run("UPDATE categories SET hidden = 0 WHERE portal_id = ? AND kind = 'vod' AND id = '10'", [id]);
    await syncNow(id, { full: true });
    expect(vodCount(id, 'vod', '10')).toBe(30);
  });
});

describe('saveEpg / syncEpg', () => {
  test('saveEpg skips invalid programs and upserts', () => {
    const id = addPortal(portal);
    saveEpg(id, {
      bogus: 'not an array' as any,
      '5': [
        { start_timestamp: 100, stop_timestamp: 200, name: 'A', descr: '', id: 7 },
        { start_timestamp: 300, duration: '60', ch_id: '6' },
        { start_timestamp: 0, stop_timestamp: 50 },
        { start_timestamp: 500, stop_timestamp: 400 },
        { start_timestamp: 1000 },
      ],
    });
    expect(sql.all('SELECT channel_id, start, stop, title, descr, program_id FROM epg WHERE portal_id = ? ORDER BY start', [id])).toEqual([
      { channel_id: '5', start: 100, stop: 200, title: 'A', descr: null, program_id: '7' },
      { channel_id: '6', start: 300, stop: 360, title: null, descr: null, program_id: null },
    ]);
    saveEpg(id, { '5': [{ start_timestamp: 100, stop_timestamp: 250, name: 'B', descr: 'd', id: 8 }] });
    expect(sql.get('SELECT stop, title, descr, program_id FROM epg WHERE portal_id = ? AND channel_id = ? AND start = 100', [id, '5'])).toEqual({
      stop: 250,
      title: 'B',
      descr: 'd',
      program_id: '8',
    });
  });

  test('syncEpg uses the epgHours setting and prunes programs older than a week', async () => {
    const before = getSetting('epgHours', 24);
    setSetting('epgHours', 48);
    try {
      const id = addPortal(portal);
      const old = nowSec() - 8 * 86400;
      sql.run("INSERT INTO epg (portal_id, channel_id, start, stop, title) VALUES (?, '1', ?, ?, 'old')", [id, old, old + 60]);
      await syncEpg(id);
      expect(portal.requests.find((r) => r.query.action === 'get_epg_info')!.query.period).toBe('48');
      expect(sql.get("SELECT COUNT(*) AS n FROM epg WHERE portal_id = ? AND title = 'old'", [id]).n).toBe(0);
      expect(sql.get('SELECT COUNT(*) AS n FROM epg WHERE portal_id = ?', [id]).n).toBe(12);
      expect(portalRow(id).last_epg_at).toBeGreaterThan(0);
    } finally {
      setSetting('epgHours', before);
    }
  });
});

describe('vodRow', () => {
  test('maps portal item fields', () => {
    const id = addPortal(portal);
    const base = 'http://h.example/portal/';
    vodRow(id, 'vod', 'c', { id: 1, series: [1, '2'], is_series: '1', name: 'N', rating_imdb: 'N/A', rating_kinopoisk: '6.5', cover_big: '/c.jpg', duration: '50' }, 0, 9, base);
    vodRow(id, 'vod', 'c', { id: 2, series: [], o_name: 'Orig', pic: 'p.png', rating_imdb: '7', time: '90', genres_str: 'G', director: 'D', actors: 'A', added: '2024', year: 2020, description: 'desc', cmd: 'cmd2' }, 1, 9, base);
    vodRow(id, 'vod', 'c', { id: 3, series: 'x' }, 2, 9, base);
    const rows = sql.all('SELECT * FROM vod_items WHERE portal_id = ? ORDER BY sort', [id]);
    expect(rows[0]).toMatchObject({ id: '1', name: 'N', o_name: null, rating: '6.5', poster: 'http://h.example/c.jpg', duration: '50', gen: 9 });
    expect(JSON.parse(rows[0].extra)).toEqual({ series: [1, 2], isSeries: true });
    expect(rows[1]).toMatchObject({
      id: '2',
      name: 'Orig',
      o_name: 'Orig',
      rating: '7',
      poster: 'http://h.example/portal/misc/logos/320/p.png',
      duration: '90',
      genres: 'G',
      director: 'D',
      actors: 'A',
      added: '2024',
      year: '2020',
      description: 'desc',
      cmd: 'cmd2',
    });
    expect(JSON.parse(rows[1].extra)).toEqual({});
    expect(rows[2]).toMatchObject({ id: '3', name: '#3', rating: null, poster: null, cmd: null });

    // Upsert keeps one row per (portal, kind, category, id).
    vodRow(id, 'vod', 'c', { id: 3, name: 'Three' }, 5, 10, base);
    expect(sql.get("SELECT name, sort, gen FROM vod_items WHERE portal_id = ? AND id = '3'", [id])).toEqual({ name: 'Three', sort: 5, gen: 10 });
  });
});

describe('ensureCategory / waitForCategory', () => {
  const addCat = (id: number, kind: string, cat: string, synced: number | null = null) =>
    sql.run('INSERT INTO categories (portal_id, kind, id, title, synced_at) VALUES (?, ?, ?, ?, ?)', [id, kind, cat, `Cat ${cat}`, synced]);

  test('unknown category is a 404', () => {
    const id = addPortal(portal);
    expect(() => ensureCategory(id, 'vod', 'nope')).toThrow(HttpError);
    try {
      ensureCategory(id, 'vod', 'nope');
    } catch (err: any) {
      expect(err.statusCode).toBe(404);
      expect(err.message).toBe('Category not found');
    }
  });

  test('syncs all pages, drops stale rows, and is not repeated while fresh', async () => {
    const id = addPortal(portal);
    addCat(id, 'vod', '10');
    sql.run("INSERT INTO vod_items (portal_id, kind, category_id, id, name, gen) VALUES (?, 'vod', '10', 'gone', 'Gone', 1)", [id]);
    portal.state.movies.push({ name: 'no id' });

    const job = ensureCategory(id, 'vod', '10')!;
    expect(job).toMatchObject({ done: false, error: null });
    expect(ensureCategory(id, 'vod', '10')).toBe(job);
    await job.promise;
    expect(job).toMatchObject({ done: true, error: null });

    expect(vodCount(id, 'vod', '10')).toBe(30);
    expect(sql.get("SELECT COUNT(*) AS n FROM vod_items WHERE portal_id = ? AND id = 'gone'", [id]).n).toBe(0);
    const cat = sql.get("SELECT item_count, synced_at FROM categories WHERE portal_id = ? AND kind = 'vod' AND id = '10'", [id]);
    expect(cat.item_count).toBe(30);
    expect(cat.synced_at).toBeGreaterThan(0);
    const sorts = sql.all("SELECT id, sort FROM vod_items WHERE portal_id = ? AND category_id = '10' ORDER BY sort", [id]);
    expect(sorts[0]).toEqual({ id: '5000', sort: 0 });
    expect(sorts[29]).toEqual({ id: '5029', sort: 29 });
    expect(portal.calls.filter((c) => c === 'vod.get_ordered_list')).toHaveLength(3);

    // Fresh now: nothing to do, unless forced.
    expect(ensureCategory(id, 'vod', '10')).toBeNull();
    expect(await waitForCategory(id, 'vod', '10', 10)).toEqual({ complete: true });
    const forced = ensureCategory(id, 'vod', '10', true)!;
    expect(forced).not.toBe(job);
    await forced.promise;
    expect(forced.error).toBeNull();
  });

  test('records job errors (Error and non-Error)', async () => {
    const id = addPortal(portal);
    addCat(id, 'vod', '10');
    portal.state.fail['vod.get_ordered_list'] = 'http500';
    const job = ensureCategory(id, 'vod', '10')!;
    await job.promise;
    expect(job).toMatchObject({ done: true, error: 'Portal responded HTTP 500' });
    expect(sql.get("SELECT synced_at FROM categories WHERE portal_id = ? AND id = '10'", [id]).synced_at).toBeNull();

    vi.spyOn(StalkerClient.prototype, 'vodList').mockRejectedValueOnce('weird');
    const job2 = ensureCategory(id, 'vod', '10')!;
    await job2.promise;
    expect(job2.error).toBe('weird');
  });

  test('waitForCategory returns as soon as enough rows exist', async () => {
    const id = addPortal(portal);
    addCat(id, 'series', '20');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    vi.spyOn(StalkerClient.prototype, 'vodList').mockImplementationOnce(async (_kind, _cat, onPage) => {
      await new Promise((r) => setTimeout(r, 300));
      onPage!([{ id: 'a', name: 'A' }], 1, 1, 2);
      await gate;
      onPage!([{ id: 'b', name: 'B' }], 2, 1, 2);
      return [];
    });
    expect(await waitForCategory(id, 'series', '20', 1)).toEqual({ complete: false });
    expect(vodCount(id, 'series', '20')).toBe(1);
    expect(sql.get("SELECT item_count FROM categories WHERE portal_id = ? AND id = '20'", [id]).item_count).toBe(2);
    release();
    expect(await waitForCategory(id, 'series', '20', 100)).toEqual({ complete: true });
    expect(vodCount(id, 'series', '20')).toBe(2);
  });

  test('waitForCategory throws 502 when the sync failed with nothing cached', async () => {
    const id = addPortal(portal);
    addCat(id, 'vod', '10');
    portal.state.fail['vod.get_ordered_list'] = 'http403';
    await expect(waitForCategory(id, 'vod', '10', 5)).rejects.toMatchObject({ statusCode: 502, message: expect.stringContaining('HTTP 403') });
  });

  test('waitForCategory serves stale rows when a refresh fails', async () => {
    const id = addPortal(portal);
    addCat(id, 'vod', '10', nowSec() - 13 * 3600);
    sql.run("INSERT INTO vod_items (portal_id, kind, category_id, id, name) VALUES (?, 'vod', '10', 'old', 'Old')", [id]);
    portal.state.fail['vod.get_ordered_list'] = 'http500';
    expect(await waitForCategory(id, 'vod', '10', 5)).toEqual({ complete: true });
    expect(vodCount(id, 'vod', '10')).toBe(1);
  });
});

describe('scheduler', () => {
  test('schedulerTick starts due syncs and EPG refreshes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Let any background work from earlier tests settle, then start from an empty portal table.
    sql.run('DELETE FROM portals');
    const now = nowSec();
    const never = addPortal(portal);
    const stale = addPortal(portal, { last_sync_at: now - 13 * 3600, last_epg_at: now });
    const noEpg = addPortal(portal, { last_sync_at: now });
    const oldEpg = addPortal(portal, { last_sync_at: now, last_epg_at: now - 5 * 3600 });
    const fresh = addPortal(portal, { last_sync_at: now - 60, last_epg_at: now - 60 });
    const broken = addPortal({ ...portal, url: `${await closedPortUrl()}/c/` }, { last_sync_at: now, last_epg_at: null });

    schedulerTick();
    expect(getSyncState(never).running).toBe(true);
    const staleState = getSyncState(stale);
    expect(staleState.running).toBe(true);
    // Running syncs are left alone on the next tick.
    schedulerTick();
    expect(getSyncState(stale)).toBe(staleState);

    await waitSyncIdle(never);
    await waitSyncIdle(stale);
    await waitFor(() => portalRow(noEpg).last_epg_at !== null && portalRow(oldEpg).last_epg_at > now - 3600, 5000, 'epg refresh');
    await waitFor(() => warn.mock.calls.some((c) => String(c[0]).startsWith(`[epg ${broken}]`)), 5000, 'epg warning');

    expect(getSyncState(never).stage).toBe('done');
    expect(getSyncState(noEpg).stage).toBe('idle');
    expect(getSyncState(fresh).stage).toBe('idle');
    expect(portalRow(fresh).last_epg_at).toBe(now - 60);
    expect(warn.mock.calls.find((c) => String(c[0]).startsWith(`[epg ${broken}]`))![0]).toMatch(/Could not connect to portal/);
  });

  test('startScheduler runs a tick after 5s and then every 15 minutes', async () => {
    sql.run('DELETE FROM portals');
    const id = addPortal({ ...portal, url: `${await closedPortUrl()}/c/` });
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] });
    startScheduler();
    expect(vi.getTimerCount()).toBe(2);
    expect(getSyncState(id).running).toBe(false);
    vi.advanceTimersByTime(5_000);
    expect(getSyncState(id).running).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(15 * 60_000);
    expect(vi.getTimerCount()).toBe(1);
    vi.useRealTimers();
    await waitSyncIdle(id);
    expect(getSyncState(id)).toMatchObject({ stage: 'failed', error: expect.stringMatching(/Could not connect/) });
  });
});
