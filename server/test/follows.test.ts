import { afterAll, afterEach, beforeEach, describe, expect, test } from 'vitest';
import { buildApp } from '../src/app.ts';
import { setSetting, sql } from '../src/db.ts';
import { activeDownloadDone, downloadLimits, getDownload, initDownloads, stopDownloads } from '../src/downloads.ts';
import { checkFollows, episodeDownload, followTiming, initFollows, listFollows, stopFollows } from '../src/follows.ts';
import { addPortal, waitFor } from './helpers/feat-util.ts';
import { defaultState, startMockPortal } from './helpers/mockPortal.ts';

const portal = await startMockPortal();
const app = await buildApp({ logger: false });
const pid = addPortal(portal);
const SHOW = '9001:9001';
const addShow = () =>
  sql.run("INSERT OR IGNORE INTO vod_items (portal_id, kind, category_id, id, name, cmd) VALUES (?, 'series', '1', ?, 'Show One', '')", [pid, SHOW]);
addShow();

// Downloads queued by these tests wait: the download hours are set to start two hours from now.
const h = new Date().getHours();
beforeEach(() => {
  Object.assign(portal.state, defaultState(portal.base));
  downloadLimits.minFreeBytes = 0;
  setSetting('downloadWindow', { start: (h + 2) % 24, end: (h + 3) % 24 });
  initDownloads();
});
afterEach(async () => {
  stopFollows();
  stopDownloads();
  await activeDownloadDone();
  sql.run('DELETE FROM downloads');
  sql.run('DELETE FROM follows');
  addShow();
});
afterAll(async () => {
  await app.close();
  await portal.close();
});

const follow = (body: unknown) => app.inject({ method: 'POST', url: `/api/p/${pid}/follows`, payload: body as any });
const show = { kind: 'series', seriesId: SHOW, title: 'Show One', poster: 'p.jpg' };
const queuedIds = () => sql.all<{ item_id: string }>('SELECT item_id FROM downloads ORDER BY item_id').map((r) => r.item_id);

describe('following', () => {
  test('remembers the episodes already out without downloading them; following again changes nothing', async () => {
    const res = await follow(show);
    expect(res.json()).toMatchObject({ portalId: pid, kind: 'series', seriesId: SHOW, title: 'Show One', poster: 'p.jpg', episodes: 5, error: null });
    expect(queuedIds()).toEqual([]);
    expect((await follow({ ...show, title: 'Renamed' })).json().title).toBe('Show One');
    expect((await app.inject('/api/follows')).json()).toHaveLength(1);
  });

  test('validates the request', async () => {
    expect((await follow({})).json()).toEqual({ error: 'kind must be series or vod' });
    expect((await follow({ kind: 'series', seriesId: SHOW })).json()).toEqual({ error: 'seriesId and title are required' });
    expect((await follow({ kind: 'vod', title: 'x' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/p/999/follows', payload: show })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/p/${pid}/follows` })).statusCode).toBe(400);
    expect((await follow({ ...show, seriesId: 'nope' })).json()).toEqual({ error: 'Item not found' });
  });

  test('unfollow', async () => {
    await follow({ ...show, poster: undefined });
    expect(listFollows()[0].poster).toBeNull();
    const url = `/api/p/${pid}/follows/series/${encodeURIComponent(SHOW)}`;
    expect((await app.inject({ method: 'DELETE', url })).json()).toEqual({ ok: true });
    expect((await app.inject({ method: 'DELETE', url })).statusCode).toBe(404);
    expect(listFollows()).toEqual([]);
  });
});

describe('checking', () => {
  test('new episodes are queued (shaped like the app does it), once', async () => {
    await follow(show);
    portal.state.seasons[1] = { ...portal.state.seasons[1], series: [1, 2, 3] };
    const res = await app.inject({ method: 'POST', url: '/api/follows/check' });
    expect(res.json()).toEqual({ queued: 1 });
    expect(queuedIds()).toEqual([`${SHOW}:9001:2:3`]);
    const d = getDownload(sql.get<{ id: string }>('SELECT id FROM downloads')!.id)!;
    expect(d).toMatchObject({ status: 'queued', waiting: true, title: 'Show One', subtitle: 'Season 2 · Episode 3', poster: 'p.jpg' });
    expect(d.request).toEqual({ kind: 'episode', seriesKind: 'series', seriesId: SHOW, cmd: 'season2cmd', episode: 3, seasonId: '9001:2' });
    expect(listFollows()[0]).toMatchObject({ episodes: 6, error: null });
    expect(await checkFollows()).toBe(0);
  });

  test('a running check is shared', async () => {
    await follow(show);
    const [a, b] = [checkFollows(), checkFollows()];
    expect(a).toBe(b);
    expect(await a).toBe(0);
  });

  test('a failed check keeps what was queued and records why', async () => {
    await follow(show);
    portal.state.seasons[0] = { ...portal.state.seasons[0], series: [1, 2, 3, 4, 5] };
    downloadLimits.minFreeBytes = Number.MAX_SAFE_INTEGER; // the server is "full"
    expect(await checkFollows()).toBe(0);
    expect(listFollows()[0].error).toMatch(/^Not enough free space/);
    expect(listFollows()[0].episodes).toBe(5);

    downloadLimits.minFreeBytes = 0;
    expect(await checkFollows()).toBe(2);
    expect(listFollows()[0]).toMatchObject({ episodes: 7, error: null });

    sql.run('DELETE FROM vod_items WHERE id = ?', [SHOW]); // gone from the catalog
    await checkFollows();
    expect(listFollows()[0].error).toBe('Item not found');
  });

  test('checks shortly after start, then periodically', async () => {
    await follow(show);
    sql.run('UPDATE follows SET checked_at = 1');
    Object.assign(followTiming, { firstCheckMs: 10, everyMs: 30 });
    initFollows();
    await waitFor(() => listFollows()[0].checkedAt !== 1, 2000, 'first check');
    sql.run('UPDATE follows SET checked_at = 1');
    await waitFor(() => listFollows()[0].checkedAt !== 1, 2000, 'periodic check');
    stopFollows();
    Object.assign(followTiming, { firstCheckMs: 60_000, everyMs: 6 * 3600_000 });
  });

  test('episodeDownload keeps the episode id for has_files portals', () => {
    const d = episodeDownload('vod', 'm', 'M', null, { id: '1', name: 'S1', episodes: [] }, { num: 2, name: 'E2', cmd: '', id: 'f9' });
    expect(d).toMatchObject({ itemId: 'm:1:2', request: { episodeId: 'f9', cmd: '' }, data: { episodeId: 'f9', seasonName: 'S1' } });
  });
});
