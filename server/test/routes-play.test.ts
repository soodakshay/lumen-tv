import { afterAll, afterEach, beforeEach, describe, expect, test } from 'vitest';
import { buildApp } from '../src/app.ts';
import { sql } from '../src/db.ts';
import { stopAllSessions } from '../src/stream.ts';
import { startSync } from '../src/sync.ts';
import { addPortal, waitSyncIdle } from './helpers/feat-util.ts';
import { defaultState, startMockPortal } from './helpers/mockPortal.ts';

const portal = await startMockPortal();
const app = await buildApp({ logger: false });
afterAll(async () => {
  stopAllSessions();
  await app.close();
  await portal.close();
});
beforeEach(() => {
  Object.assign(portal.state, defaultState(portal.base));
  portal.requests.length = 0;
});
afterEach(() => stopAllSessions());

const pid = addPortal(portal);
startSync(pid);
await waitSyncIdle(pid);
sql.run("INSERT INTO vod_items (portal_id, kind, category_id, id, name, cmd) VALUES (?, 'vod', '10', 'm1', 'Movie', '/media/file_5000.mpg')", [pid]);
sql.run("INSERT INTO vod_items (portal_id, kind, category_id, id, name, cmd) VALUES (?, 'vod', '10', 'm2', 'Files', '/media/m2.mpg')", [pid]);
sql.run("INSERT INTO channels (portal_id, id, name, cmd) VALUES (?, 'rtmp', 'RTMP', 'ffmpeg rtmp://example/live'), (?, 'nocmd', 'No cmd', NULL)", [pid, pid]);

const play = (body: unknown, p: number | string = pid) =>
  app.inject({ method: 'POST', url: `/api/p/${p}/play`, ...(body === undefined ? {} : { payload: body as any }) });
const linkRequests = () => portal.requests.filter((r) => r.query.action === 'create_link').map((r) => r.query);

describe('live', () => {
  test('resolves a channel via create_link and proxies the HLS stream', async () => {
    const res = await play({ kind: 'live', id: 100 });
    expect(res.statusCode).toBe(200);
    const r = res.json();
    expect(r).toEqual({ sessionId: expect.any(String), url: `/stream/${r.sessionId}/index.m3u8`, type: 'hls', offset: 0, seek: 0 });
    expect(linkRequests()).toEqual([expect.objectContaining({ type: 'itv', cmd: 'ffmpeg http://localhost/ch/100', series: '' })]);

    // The session fetches upstream with STB headers (the mock rejects other user agents).
    const pl = await app.inject(r.url);
    expect(pl.statusCode).toBe(200);
    expect(pl.body).toContain(`/stream/${r.sessionId}/r?u=`);
  });

  test.each([
    ['a localhost link', () => (portal.state.responses['itv.create_link'] = { cmd: 'ffmpeg http://localhost:88/xyz' })],
    ['an empty link', () => (portal.state.responses['itv.create_link'] = { cmd: '' })],
    ['a create_link failure', () => (portal.state.fail['itv.create_link'] = 'http500')],
  ])('falls back to the channel cmd on %s', async (_label, setup) => {
    setup();
    const res = await play({ kind: 'live', id: '101' });
    expect(res.statusCode).toBe(200);
    // http://localhost/ch/101 isn't HLS or a file → remuxed (live) through ffmpeg.
    expect(res.json()).toMatchObject({ type: 'hls', offset: 0, seek: 0 });
  });

  test('unplayable or missing links are 502, unknown channels 404', async () => {
    portal.state.responses['itv.create_link'] = { cmd: 'ffmpeg http://localhost/x' };
    const rtmp = await play({ kind: 'live', id: 'rtmp' });
    expect(rtmp.statusCode).toBe(502);
    expect(rtmp.json()).toEqual({ error: 'Portal returned an unplayable link: rtmp://example/live' });

    const none = await play({ kind: 'live', id: 'nocmd' });
    expect(none.statusCode).toBe(502);
    expect(none.json()).toEqual({ error: 'Portal returned an unplayable link: (empty)' });

    const missing = await play({ kind: 'live', id: 'nope' });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: 'Channel not found' });
  });
});

describe('catch-up', () => {
  test('requests an archive link for the program', async () => {
    const res = await play({ kind: 'catchup', channelId: '100', programId: 'p42' });
    expect(res.json()).toMatchObject({ type: 'hls', offset: 0, seek: 0 });
    expect(linkRequests()).toEqual([expect.objectContaining({ type: 'tv_archive', cmd: 'auto /media/p42.mpg' })]);
  });
});

describe('movies and episodes', () => {
  test('vod: byte-range file session with resume position', async () => {
    const res = await play({ kind: 'vod', id: 'm1', start: 120 });
    const r = res.json();
    expect(r).toEqual({ sessionId: expect.any(String), url: `/stream/${r.sessionId}/file`, type: 'file', offset: 0, seek: 120 });
    expect(linkRequests()).toEqual([expect.objectContaining({ type: 'vod', cmd: '/media/file_5000.mpg', series: '' })]);
    const file = await app.inject({ url: r.url, headers: { range: 'bytes=0-9' } });
    expect(file.statusCode).toBe(206);
    expect(file.rawPayload.length).toBe(10);

    expect((await play({ kind: 'vod', id: 'm1', start: 'abc' })).json().seek).toBe(0);
    expect((await play({ kind: 'vod', id: 'm1' })).json().seek).toBe(0);
  });

  test('vod: unknown movie is 404', async () => {
    const res = await play({ kind: 'vod', id: 'nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'Movie not found' });
  });

  test('episode: passes the episode number to create_link', async () => {
    const res = await play({ kind: 'episode', seriesKind: 'series', seriesId: '9001:9001', cmd: 'season1cmd', episode: 3, start: 5.9 });
    expect(res.json()).toMatchObject({ type: 'file', seek: 5 });
    expect(linkRequests()).toEqual([expect.objectContaining({ type: 'vod', cmd: 'season1cmd', series: '3' })]);
    expect((await play({ kind: 'episode', cmd: 'c', episode: 1 })).json().seek).toBe(0);

    const missing = await play({ kind: 'episode', seriesKind: 'series', seriesId: 'x', episode: 1 });
    expect(missing.statusCode).toBe(400);
    expect(missing.json()).toEqual({ error: 'Missing episode cmd' });
  });
});

describe('validation', () => {
  test('unknown kinds, missing body, bad and unknown portals', async () => {
    for (const body of [{ kind: 'radio' }, {}, undefined]) {
      const res = await play(body);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'Unknown play kind' });
    }
    const bad = await play({ kind: 'live', id: '100' }, 'abc');
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({ error: 'Invalid portal' });
    const unknown = await play({ kind: 'live', id: '100' }, 99999);
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ error: 'Portal not found' });
  });

  test('stream URLs for unknown sessions are 410', async () => {
    const res = await app.inject('/stream/nope/index.m3u8');
    expect(res.statusCode).toBe(410);
    expect(res.json()).toEqual({ error: 'Stream session expired' });
  });
});

describe('movies with separately listed files (has_files)', () => {
  test('falls back to the best-quality file when the movie cmd has nothing to play', async () => {
    portal.state.vodFiles = { m2: [{ id: 'f1', quality: '3' }, { id: 'f2', quality: '6' }, { id: 'f3' }] };
    const res = await play({ kind: 'vod', id: 'm2', start: 60 });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ seek: 60 });
    // Movies send no episode number.
    expect(linkRequests().map((q) => [q.cmd, q.series])).toEqual([['/media/m2.mpg', ''], ['/media/file_f2.mpg', '']]);
    const list = portal.requests.find((r) => r.query.action === 'get_ordered_list' && r.query.movie_id)!.query;
    expect(list).toMatchObject({ type: 'vod', movie_id: 'm2', season_id: '0', episode_id: '0', p: '1' });
  });

  test('no files either → 502 unplayable', async () => {
    portal.state.vodFiles = { m2: [] };
    const res = await play({ kind: 'vod', id: 'm2' });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'Portal returned an unplayable link: (empty)' });
  });
});

describe('episodes listed with files (has_files portals)', () => {
  test('an episode without a cmd plays its best file, looked up by season and episode id', async () => {
    portal.state.vodFiles = { 'show:s1:e9': [{ id: 'f9', quality: '6' }] };
    const res = await play({ kind: 'episode', seriesKind: 'vod', seriesId: 'show', episode: 3, seasonId: 's1', episodeId: 'e9', start: 30 });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ seek: 30 });
    expect(linkRequests().map((q) => [q.cmd, q.series])).toEqual([['/media/file_f9.mpg', '3']]);
    const list = portal.requests.find((r) => r.query.movie_id)!.query;
    expect(list).toMatchObject({ movie_id: 'show', season_id: 's1', episode_id: 'e9' });
  });

  test('a cmd that yields nothing falls back to the episode files; season defaults to 0', async () => {
    portal.state.responses['vod.create_link'] = (q: Record<string, string>) => ({ cmd: q.cmd.startsWith('/media/file_') ? `${portal.base}/movie/x.mp4` : '' });
    portal.state.vodFiles = { 'show:e9': [{ id: 'f1' }] };
    const res = await play({ kind: 'episode', seriesKind: 'series', seriesId: 'show', cmd: 'old', episode: 1, episodeId: 'e9' });
    expect(res.statusCode).toBe(200);
    expect(linkRequests().map((q) => [q.cmd, q.series])).toEqual([['old', '1'], ['/media/file_f1.mpg', '1']]);
  });

  test('neither cmd nor episode id → 400', async () => {
    const res = await play({ kind: 'episode', seriesKind: 'vod', seriesId: 'show', episode: 1 });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'Missing episode cmd' });
  });
});

const inject = (method: 'PUT', url: string, payload?: object) => app.inject({ method, url, payload });

describe('audio choice', () => {
  afterEach(() => {
    sql.run("DELETE FROM settings WHERE key = 'audioLanguage'");
    delete process.env.FAKE_FFMPEG_AUDIO;
  });

  test('audioLanguage setting: validated, then remuxed streams prefer it; an explicit track wins', async () => {
    expect((await inject('PUT', '/api/settings', { audioLanguage: 'klingon' })).statusCode).toBe(400);
    expect((await inject('PUT', '/api/settings', { audioLanguage: 'toString' })).statusCode).toBe(400);
    expect((await inject('PUT', '/api/settings', { audioLanguage: 'eng' })).json()).toMatchObject({ audioLanguage: 'eng' });
    process.env.FAKE_FFMPEG_AUDIO = 'fre,eng';
    portal.state.responses['itv.create_link'] = { cmd: '' }; // falls back to http://localhost/ch/101 → remuxed
    const auto = (await play({ kind: 'live', id: '101' })).json();
    expect((await app.inject(`/api/streams/${auto.sessionId}/tracks`)).json()).toMatchObject({ native: false, selected: 1 });
    const pick = (await play({ kind: 'live', id: '101', audio: 0 })).json();
    expect((await app.inject(`/api/streams/${pick.sessionId}/tracks`)).json()).toMatchObject({ selected: 0 });
    expect((await inject('PUT', '/api/settings', { audioLanguage: '' })).json()).toMatchObject({ audioLanguage: '' });
  });

  test('audio must be a track number', async () => {
    for (const audio of [-1, 1.5, 'x']) {
      const res = await play({ kind: 'live', id: '101', audio });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'audio must be a track number' });
    }
  });
});
