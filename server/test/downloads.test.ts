import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { config } from '../src/config.ts';
import { setSetting, sql } from '../src/db.ts';
import {
  activeDownloadDone,
  addDownload,
  removeDownload,
  downloadConcurrency,
  downloadFile,
  downloadLimits,
  ffmpegError,
  downloadsDir,
  freeBytes,
  getDownload,
  inWindow,
  initDownloads,
  stopDownloads,
} from '../src/downloads.ts';
import { fileName } from '../src/routes/downloads.ts';
import { addPortal, tmpDir, waitFor } from './helpers/feat-util.ts';
import { defaultState, startMockPortal } from './helpers/mockPortal.ts';

const portal = await startMockPortal();
const app = await buildApp({ logger: false });
const realFfmpeg = config.ffmpegPath;
const scratch = tmpDir();

const pid = addPortal(portal);
sql.run("INSERT INTO vod_items (portal_id, kind, category_id, id, name, cmd) VALUES (?, 'vod', '10', 'm1', 'Movie', '/media/file_5000.mpg')", [pid]);
sql.run("INSERT INTO vod_items (portal_id, kind, category_id, id, name, cmd) VALUES (?, 'vod', '10', 'm2', 'Movie 2', '/media/file_5001.mpg')", [pid]);

afterAll(async () => {
  stopDownloads();
  await activeDownloadDone();
  await app.close();
  await portal.close();
});

beforeEach(() => {
  Object.assign(portal.state, defaultState(portal.base));
  downloadLimits.minFreeBytes = 0;
  downloadLimits.progressEveryMs = 0;
  downloadLimits.stallMs = 60_000;
  downloadLimits.attempts = 1;
  downloadLimits.retryDelayMs = 0;
  setSetting('downloadConcurrency', 1);
  setSetting('downloadWindow', null);
  initDownloads(); // afterEach stops the queue (like a shutdown); start it again
});

afterEach(async () => {
  stopDownloads();
  await activeDownloadDone();
  sql.run('DELETE FROM downloads');
  fs.rmSync(downloadsDir(), { recursive: true, force: true });
  delete process.env.FAKE_FFMPEG;
  delete process.env.FAKE_FFMPEG_ARGS;
  delete process.env.FAKE_FFMPEG_NODURATION;
  delete process.env.FAKE_FFMPEG_FAIL_ONCE;
  delete process.env.FAKE_FFMPEG_PAUSE;
  config.ffmpegPath = realFfmpeg;
  vi.restoreAllMocks();
});

const movie = (id = 'm1', extra: Record<string, unknown> = {}) => ({
  request: { kind: 'vod', id },
  itemId: id,
  title: 'Movie',
  poster: 'http://img/p.jpg',
  ...extra,
});
const add = (body: unknown, p: number | string = pid) =>
  app.inject({ method: 'POST', url: `/api/p/${p}/downloads`, ...(body === undefined ? {} : { payload: body as any }) });
const list = async () => (await app.inject('/api/downloads')).json();
const status = (id: string) => getDownload(id)?.status;
const until = (id: string, s: string) => waitFor(() => status(id) === s, 5000, `download ${s}`);

describe('adding', () => {
  test('validates the request', async () => {
    expect((await add(undefined)).json()).toEqual({ error: 'Only movies and episodes can be downloaded' });
    expect((await add({ request: { kind: 'live', id: '1' }, itemId: '1', title: 'x' })).statusCode).toBe(400);
    expect((await add({ request: { kind: 'vod', id: '1' }, itemId: '', title: 'x' })).json()).toEqual({ error: 'itemId and title are required' });
    expect((await add({ request: { kind: 'vod', id: '1' }, itemId: '1', title: '  ' })).statusCode).toBe(400);
    expect((await add({ request: { kind: 'vod', id: '1' }, itemId: '1' })).statusCode).toBe(400);
    expect((await add(movie(), 999)).json()).toEqual({ error: 'Portal not found' });
    expect((await add(movie(), 'x')).statusCode).toBe(400);
  });

  test('a movie is resolved, saved as MP4 with progress, then listed as ready', async () => {
    const argsFile = path.join(scratch, 'args.json');
    process.env.FAKE_FFMPEG_ARGS = argsFile;
    const res = await add(movie('m1', { subtitle: '1999', data: { note: 1 } }));
    expect(res.statusCode).toBe(200);
    const d = res.json();
    expect(d).toMatchObject({ portalId: pid, kind: 'vod', itemId: 'm1', title: 'Movie', subtitle: '1999', data: { note: 1 }, request: { kind: 'vod', id: 'm1' }, status: 'downloading' });

    await waitFor(() => getDownload(d.id)?.progress === 0.5, 5000, 'progress 50%');
    expect(getDownload(d.id)).toMatchObject({ duration: 100, bytes: 1234 });
    await until(d.id, 'ready');
    expect(getDownload(d.id)).toMatchObject({ progress: 1, bytes: 18, duration: 100, error: null });
    expect(fs.readFileSync(downloadFile(d.id), 'utf8')).toBe('MP4DATA-0123456789');

    const args: string[] = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    expect(args).toContain(`${portal.base}/movie/${encodeURIComponent('/media/file_5000.mpg')}_0.mp4`);
    expect(args.join(' ')).toContain('-movflags +faststart -f mp4');
    expect(args[args.indexOf('-user_agent') + 1]).toContain('MAG');
    expect(args[args.indexOf('-headers') + 1]).toContain('Cookie: ');

    const l = await list();
    expect(l.items).toEqual([expect.objectContaining({ id: d.id, status: 'ready' })]);
    expect(typeof l.freeBytes).toBe('number');
  });

  test('episodes download too; adding the same item again returns it', async () => {
    const ep = {
      request: { kind: 'episode', seriesKind: 'series', seriesId: 's1', cmd: '/media/s1.mpg', episode: 2 },
      itemId: 's1:1:2',
      title: 'Show',
      subtitle: 'Season 1 · Episode 2',
    };
    const d = (await add(ep)).json();
    expect((await add(ep)).json().id).toBe(d.id);
    await until(d.id, 'ready');
    expect((await add(ep)).json()).toMatchObject({ id: d.id, status: 'ready' });
  });

  test('without a known length, progress stays empty but bytes are reported', async () => {
    process.env.FAKE_FFMPEG_NODURATION = '1';
    const d = (await add(movie())).json();
    await waitFor(() => getDownload(d.id)?.bytes === 1234, 5000, 'bytes');
    expect(getDownload(d.id)!.progress).toBeNull();
    await until(d.id, 'ready');
    expect(getDownload(d.id)!.duration).toBeNull();
  });

  test('progress writes are throttled', async () => {
    downloadLimits.progressEveryMs = 60_000;
    const d = (await add(movie())).json();
    await waitFor(() => getDownload(d.id)?.bytes === 1234, 5000, 'first progress');
    await until(d.id, 'ready');
  });

  test('one download at a time: the next waits in the queue', async () => {
    process.env.FAKE_FFMPEG = 'slow';
    const argsFile = path.join(scratch, 'slow-args.json');
    fs.rmSync(argsFile, { force: true });
    process.env.FAKE_FFMPEG_ARGS = argsFile;
    const a = (await add(movie('m1'))).json();
    const b = (await add(movie('m2'))).json();
    expect(b.status).toBe('queued');
    await waitFor(() => fs.existsSync(argsFile), 5000, 'ffmpeg running');
    delete process.env.FAKE_FFMPEG;
    // Deleting the running one starts the next.
    expect((await app.inject({ method: 'DELETE', url: `/api/downloads/${a.id}` })).json()).toEqual({ ok: true });
    await until(b.id, 'ready');
    expect(getDownload(a.id)).toBeNull();
  });
});

describe('signed link', () => {
  test('a link for ready downloads only', async () => {
    const d = (await add(movie())).json();
    await until(d.id, 'ready');
    expect((await app.inject(`/api/downloads/${d.id}/link`)).json()).toEqual({ url: `/api/downloads/${d.id}/file` });
    expect((await app.inject('/api/downloads/nope/link')).statusCode).toBe(404);
  });
});

describe('download hours', () => {
  const at = (hour: number) => new Date(2026, 0, 1, hour, 30);
  test('inWindow: any time without a window; plain and past-midnight windows', () => {
    expect(inWindow(null, at(12))).toBe(true);
    expect([0, 1, 6, 7].map((x) => inWindow({ start: 1, end: 7 }, at(x)))).toEqual([false, true, true, false]);
    expect([22, 23, 0, 6, 7, 12].map((x) => inWindow({ start: 23, end: 7 }, at(x)))).toEqual([false, true, true, true, false, false]);
    expect(inWindow()).toBe(true); // setting unset
  });

  test('outside the hours downloads wait; Start now runs one anyway', async () => {
    const h = new Date().getHours();
    const res = await app.inject({ method: 'PUT', url: '/api/settings', payload: { downloadWindow: { start: (h + 2) % 24, end: (h + 3) % 24 } } });
    expect(res.json().downloadWindow).toEqual({ start: (h + 2) % 24, end: (h + 3) % 24 });
    const a = (await add(movie('m1'))).json();
    const b = (await add(movie('m2'))).json();
    expect(a).toMatchObject({ status: 'queued', waiting: true });
    expect((await list()).window).toEqual({ start: (h + 2) % 24, end: (h + 3) % 24 });
    const started = await app.inject({ method: 'POST', url: `/api/downloads/${b.id}/start` });
    expect(started.json()).toMatchObject({ id: b.id, waiting: false });
    await until(b.id, 'ready');
    expect(getDownload(a.id)).toMatchObject({ status: 'queued', waiting: true });
    // Start now on a finished one does nothing; unknown ids are 404.
    expect((await app.inject({ method: 'POST', url: `/api/downloads/${b.id}/start` })).json().status).toBe('ready');
    expect((await app.inject({ method: 'POST', url: '/api/downloads/nope/start' })).statusCode).toBe(404);

    // Opening the window (here: clearing it) starts the rest.
    await app.inject({ method: 'PUT', url: '/api/settings', payload: { downloadWindow: null } });
    await until(a.id, 'ready');
    expect((await list()).window).toBeNull();
  });

  test('deleting a download started with Start now', async () => {
    const h = new Date().getHours();
    setSetting('downloadWindow', { start: (h + 2) % 24, end: (h + 3) % 24 });
    const a = (await add(movie('m1'))).json();
    await app.inject({ method: 'DELETE', url: `/api/downloads/${a.id}` });
    expect((await app.inject({ method: 'POST', url: `/api/downloads/${a.id}/start` })).statusCode).toBe(404);
  });

  test('bad windows are rejected; a bad stored one means any time', async () => {
    for (const w of [{ start: 1, end: 1 }, { start: -1, end: 5 }, { start: 1, end: 24 }, { start: 1.5, end: 3 }, { start: 1 }, 'night']) {
      const res = await app.inject({ method: 'PUT', url: '/api/settings', payload: { downloadWindow: w } });
      expect(res.statusCode).toBe(400);
    }
    setSetting('downloadWindow', { start: 3, end: 3 });
    expect((await list()).window).toBeNull();
  });
});

describe('speed', () => {
  test('shown while downloading, from the bytes written since the last update', async () => {
    const pause = path.join(scratch, 'pause');
    fs.writeFileSync(pause, '1');
    process.env.FAKE_FFMPEG_PAUSE = pause;
    const d = (await add(movie())).json();
    expect(d.speed).toBeNull();
    await waitFor(() => getDownload(d.id)?.speed != null, 5000, 'speed');
    const item = (await list()).items[0];
    expect(item.speed).toBeGreaterThan(0);
    expect(item.bytes).toBe(1234);
    fs.rmSync(pause);
    await until(d.id, 'ready');
    expect(getDownload(d.id)!.speed).toBeNull();
  });
});

describe('automatic retry', () => {
  test('a failed try is retried with a fresh link, and the note is cleared on success', async () => {
    downloadLimits.attempts = 2;
    downloadLimits.retryDelayMs = 300;
    const once = path.join(scratch, 'fail-once-1');
    fs.rmSync(once, { force: true });
    process.env.FAKE_FFMPEG_FAIL_ONCE = once;
    const before = portal.calls.filter((c) => c === 'vod.create_link').length;
    const d = (await add(movie())).json();
    await waitFor(() => Boolean(getDownload(d.id)?.error), 5000, 'retry note');
    expect(getDownload(d.id)).toMatchObject({ status: 'downloading', error: "Retrying: The provider didn't open the stream (Operation timed out)." });
    await until(d.id, 'ready');
    expect(getDownload(d.id)!.error).toBeNull();
    expect(portal.calls.filter((c) => c === 'vod.create_link').length - before).toBe(2);
  });

  test('gives up after the last try', async () => {
    downloadLimits.attempts = 2;
    process.env.FAKE_FFMPEG = 'fail';
    const d = (await add(movie())).json();
    await until(d.id, 'failed');
    expect(getDownload(d.id)!.error).toBe('Input/output error Server returned 404 Not Found');
  });

  test('deleting during the pause between tries', async () => {
    downloadLimits.attempts = 2;
    downloadLimits.retryDelayMs = 300;
    const once = path.join(scratch, 'fail-once-2');
    fs.rmSync(once, { force: true });
    process.env.FAKE_FFMPEG_FAIL_ONCE = once;
    const d = (await add(movie())).json();
    await waitFor(() => Boolean(getDownload(d.id)?.error), 5000, 'retry note');
    await app.inject({ method: 'DELETE', url: `/api/downloads/${d.id}` });
    await activeDownloadDone();
    expect(getDownload(d.id)).toBeNull();
  });

  test('ffmpeg errors never show the stream URL (it holds the access token)', () => {
    expect(ffmpegError('Error opening input file http://1.2.3.4:9214/x/index.m3u8?token=SECRET. Error opening input files: Operation timed out')).toBe(
      "The provider didn't open the stream (Operation timed out).",
    );
    expect(ffmpegError('http://h/a.ts?token=S: Server returned 403 Forbidden')).toBe('<stream>: Server returned 403 Forbidden');
    expect(ffmpegError('Input/output error')).toBe('Input/output error');
  });
});

describe('parallel downloads', () => {
  test('the setting allows up to 3 at once; bad values mean 1', () => {
    for (const [v, n] of [[2, 2], [3, 3], [9, 3], [0, 1], ['x', 1], [1.6, 2]] as const) {
      setSetting('downloadConcurrency', v);
      expect(downloadConcurrency()).toBe(n);
    }
  });

  test('runs that many at once, queues the rest, and stops them all on shutdown', async () => {
    setSetting('downloadConcurrency', 2);
    process.env.FAKE_FFMPEG = 'slow';
    sql.run("INSERT OR IGNORE INTO vod_items (portal_id, kind, category_id, id, name, cmd) VALUES (?, 'vod', '10', 'm3', 'Movie 3', '/media/file_5002.mpg')", [pid]);
    const ids = [];
    for (const m of ['m1', 'm2', 'm3']) ids.push((await add(movie(m))).json().id);
    await waitFor(() => status(ids[0]) === 'downloading' && status(ids[1]) === 'downloading', 5000, 'two running');
    expect(status(ids[2])).toBe('queued');
    stopDownloads();
    await activeDownloadDone();
  });

  test('raising the limit in Settings starts queued downloads right away', async () => {
    process.env.FAKE_FFMPEG = 'slow';
    const a = (await add(movie('m1'))).json();
    const b = (await add(movie('m2'))).json();
    expect(status(b.id)).toBe('queued');
    const res = await app.inject({ method: 'PUT', url: '/api/settings', payload: { downloadConcurrency: 2 } });
    expect(res.json()).toMatchObject({ downloadConcurrency: 2 });
    expect(status(b.id)).toBe('downloading');
    expect(status(a.id)).toBe('downloading');
  });

  test('Settings rejects other values', async () => {
    for (const v of [0, 4, 1.5, 'x']) {
      const res = await app.inject({ method: 'PUT', url: '/api/settings', payload: { downloadConcurrency: v } });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'downloadConcurrency must be 1–3' });
    }
  });
});

describe('failures', () => {
  test.each([
    ['ffmpeg errors', () => (process.env.FAKE_FFMPEG = 'fail'), 'Input/output error Server returned 404 Not Found'],
    ['ffmpeg exits without output', () => (process.env.FAKE_FFMPEG = 'silent-fail'), 'ffmpeg stopped (1)'],
    ['ffmpeg is killed', () => (process.env.FAKE_FFMPEG = 'crash'), 'ffmpeg stopped (SIGKILL)'],
    ['ffmpeg is missing', () => (config.ffmpegPath = path.join(scratch, 'no-ffmpeg')), /^Could not start ffmpeg: spawn .*ENOENT/],
    ['the portal has no link', () => (portal.state.responses['vod.create_link'] = { cmd: '' }), /unplayable link/],
  ])('%s → failed with a reason, then Retry works', async (_label, setup, message) => {
    setup();
    const d = (await add(movie())).json();
    await until(d.id, 'failed');
    expect(getDownload(d.id)!.error).toMatch(message);
    expect(fs.existsSync(path.join(downloadsDir(), `${d.id}.part.mp4`))).toBe(false);

    delete process.env.FAKE_FFMPEG;
    config.ffmpegPath = realFfmpeg;
    downloadLimits.minFreeBytes = 0;
    Object.assign(portal.state, defaultState(portal.base));
    const r = await app.inject({ method: 'POST', url: `/api/downloads/${d.id}/retry` });
    expect(r.json()).toMatchObject({ id: d.id, error: null });
    await until(d.id, 'ready');
  });

  test('a download that stops making progress is stopped', async () => {
    downloadLimits.stallMs = 400;
    process.env.FAKE_FFMPEG = 'slow';
    const d = (await add(movie())).json();
    await until(d.id, 'failed');
    expect(getDownload(d.id)!.error).toBe('The download stalled (no data for 0s). Tap Retry.');
  });

  test('the free-space reserve: refused up front, re-checked when a queued download starts, and enforced mid-download', async () => {
    const big = Number.MAX_SAFE_INTEGER;
    const message = /^Not enough free space on the server: \d+\.\d GB left, and \d+\.\d GB is always kept free\. Delete some downloads first\.$/;

    // 1. Already below the reserve: refused, nothing queued.
    downloadLimits.minFreeBytes = big;
    const refused = await add(movie());
    expect(refused.statusCode).toBe(507);
    expect(refused.json().error).toMatch(message);
    expect((await list()).items).toEqual([]);

    // 2. Queued while space was fine, started after it ran out.
    downloadLimits.minFreeBytes = 0;
    process.env.FAKE_FFMPEG = 'slow';
    const argsFile = path.join(scratch, 'space-args.json');
    fs.rmSync(argsFile, { force: true });
    process.env.FAKE_FFMPEG_ARGS = argsFile;
    const first = (await add(movie('m1'))).json();
    const second = (await add(movie('m2'))).json();
    await waitFor(() => fs.existsSync(argsFile), 5000, 'ffmpeg running');

    // 3. The disk fills up during the first one: it is stopped (the watchdog checks 4× per stall window).
    downloadLimits.stallMs = 400;
    downloadLimits.minFreeBytes = big;
    // The watchdog interval was fixed when ffmpeg started (stallMs 60s → every 10s); restart it quickly.
    await app.inject({ method: 'DELETE', url: `/api/downloads/${first.id}` });
    await until(second.id, 'failed');
    expect(getDownload(second.id)!.error).toMatch(message);

    // A failed one can't be re-added while there's no room either.
    expect((await add(movie('m2'))).statusCode).toBe(507);

    downloadLimits.minFreeBytes = 0;
    fs.rmSync(argsFile, { force: true });
    const third = (await add(movie('m1'))).json();
    await waitFor(() => fs.existsSync(argsFile), 5000, 'ffmpeg running');
    downloadLimits.minFreeBytes = big;
    await until(third.id, 'failed');
    expect(getDownload(third.id)!.error).toMatch(/^Stopped: the server is down to \d+\.\d GB free \(\d+\.\d GB is always kept free\)\. Delete some downloads, then Retry\.$/);
    expect(fs.existsSync(path.join(downloadsDir(), `${third.id}.part.mp4`))).toBe(false);
  });

  test('the list reports the reserve', async () => {
    downloadLimits.minFreeBytes = 5 * 1024 ** 3;
    expect((await list()).reserveBytes).toBe(5 * 1024 ** 3);
  });

  test('adding a failed item again retries it', async () => {
    process.env.FAKE_FFMPEG = 'fail';
    const d = (await add(movie())).json();
    await until(d.id, 'failed');
    delete process.env.FAKE_FFMPEG;
    expect((await add(movie())).json()).toMatchObject({ id: d.id });
    await until(d.id, 'ready');
  });

  test('unknown movies fail; retry/delete of unknown ids are 404; retrying a ready one does nothing', async () => {
    const d = (await add(movie('nope'))).json();
    await until(d.id, 'failed');
    expect(getDownload(d.id)!.error).toBe('Movie not found');
    expect((await app.inject({ method: 'POST', url: '/api/downloads/zzz/retry' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: '/api/downloads/zzz' })).statusCode).toBe(404);

    const ok = (await add(movie())).json();
    await until(ok.id, 'ready');
    expect((await app.inject({ method: 'POST', url: `/api/downloads/${ok.id}/retry` })).json()).toMatchObject({ status: 'ready' });
  });

  test('free space unknown: downloads go ahead', async () => {
    downloadLimits.minFreeBytes = Number.MAX_SAFE_INTEGER;
    vi.spyOn(fs, 'statfsSync').mockImplementation(() => {
      throw new Error('ENOSYS');
    });
    expect(freeBytes()).toBeNull();
    const d = (await add(movie())).json();
    await until(d.id, 'ready');
  });

  test('stored data that is not JSON is returned as null', async () => {
    sql.run(
      "INSERT INTO downloads (id, portal_id, kind, item_id, title, request, data, status, created_at) VALUES ('bad', ?, 'vod', 'x', 'X', '{}', '{oops', 'failed', 1)",
      [pid],
    );
    expect(getDownload('bad')!.data).toBeNull();
  });
});

describe('the file', () => {
  async function ready(extra: Record<string, unknown> = {}) {
    const d = (await add(movie('m1', extra))).json();
    await until(d.id, 'ready');
    return `/api/downloads/${d.id}/file`;
  }

  test('serves the whole file, or byte ranges', async () => {
    const url = await ready();
    const all = await app.inject(url);
    expect(all.statusCode).toBe(200);
    expect(all.headers).toMatchObject({ 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': '18' });
    expect(all.headers['content-disposition']).toBeUndefined();
    expect(all.body).toBe('MP4DATA-0123456789');

    const range = (r: string) => app.inject({ url, headers: { range: r } });
    let res = await range('bytes=0-6');
    expect(res.statusCode).toBe(206);
    expect(res.headers).toMatchObject({ 'content-range': 'bytes 0-6/18', 'content-length': '7' });
    expect(res.body).toBe('MP4DATA');
    res = await range('bytes=8-');
    expect(res.body).toBe('0123456789');
    expect(res.headers['content-range']).toBe('bytes 8-17/18');
    res = await range('bytes=-4');
    expect(res.body).toBe('6789');
    res = await range('bytes=10-999');
    expect(res.headers['content-range']).toBe('bytes 10-17/18');
    res = await range('bytes=-999');
    expect(res.body).toBe('MP4DATA-0123456789');

    res = await range('bytes=50-');
    expect(res.statusCode).toBe(416);
    expect(res.headers['content-range']).toBe('bytes */18');
    expect((await range('bytes=5-2')).statusCode).toBe(416);
    // Multiple or malformed ranges: the whole file.
    expect((await range('bytes=0-1,4-5')).statusCode).toBe(200);
    expect((await range('bytes=-')).statusCode).toBe(200);
  });

  test('deleting a finished download removes its file', async () => {
    const url = await ready();
    const id = url.split('/')[3];
    expect(fs.existsSync(downloadFile(id))).toBe(true);
    expect((await app.inject({ method: 'DELETE', url: `/api/downloads/${id}` })).statusCode).toBe(200);
    expect(fs.existsSync(downloadFile(id))).toBe(false);
    expect((await app.inject(url)).statusCode).toBe(404);
  });

  test('?dl=1 names the file for saving', async () => {
    const url = await ready({ title: 'Amélie: Part 2', subtitle: '2001' });
    const res = await app.inject(`${url}?dl=1`);
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="Am_lie Part 2 - 2001.mp4"; filename*=UTF-8''${encodeURIComponent('Amélie Part 2 - 2001.mp4')}`,
    );
  });

  test('not ready or unknown → 404', async () => {
    process.env.FAKE_FFMPEG = 'slow';
    const d = (await add(movie())).json();
    expect((await app.inject(`/api/downloads/${d.id}/file`)).statusCode).toBe(404);
    expect((await app.inject('/api/downloads/zzz/file')).json()).toEqual({ error: 'Download not found' });
  });

  test('fileName keeps letters, numbers and simple punctuation', () => {
    expect(fileName('Movie / Title?')).toBe('Movie Title.mp4');
    expect(fileName('???')).toBe('video.mp4');
    expect(fileName('x'.repeat(200))).toBe(`${'x'.repeat(120)}.mp4`);
  });
});

describe('startup and shutdown', () => {
  test('interrupted downloads are queued again; leftovers are removed', async () => {
    fs.mkdirSync(downloadsDir(), { recursive: true });
    sql.run(
      `INSERT INTO downloads (id, portal_id, kind, item_id, title, request, status, created_at) VALUES
       ('run', ?, 'vod', 'm1', 'Movie', '{"kind":"vod","id":"m1"}', 'downloading', 1),
       ('done', ?, 'vod', 'm2', 'Movie 2', '{"kind":"vod","id":"m2"}', 'ready', 1)`,
      [pid, pid],
    );
    for (const f of ['run.part.mp4', 'done.mp4', 'orphan.mp4', 'orphan.part.mp4', 'notes.txt']) {
      fs.writeFileSync(path.join(downloadsDir(), f), 'x');
    }
    process.env.FAKE_FFMPEG = 'slow';
    initDownloads();
    expect(status('run')).toBe('downloading'); // queued again and started
    expect(fs.readdirSync(downloadsDir()).sort()).toEqual(['done.mp4']);
  });

  test('stopDownloads kills ffmpeg and leaves the row for the next start', async () => {
    stopDownloads(); // nothing running: only pauses the queue…
    const paused = (await add(movie('m2'))).json();
    expect(status(paused.id)).toBe('queued');
    sql.run('DELETE FROM downloads WHERE id = ?', [paused.id]);
    initDownloads(); // …until the next start
    process.env.FAKE_FFMPEG = 'slow';
    const argsFile = path.join(scratch, 'stop-args.json');
    fs.rmSync(argsFile, { force: true });
    process.env.FAKE_FFMPEG_ARGS = argsFile;
    const d = (await add(movie())).json();
    await waitFor(() => fs.existsSync(argsFile), 5000, 'ffmpeg running');
    stopDownloads();
    await activeDownloadDone();
    expect(status(d.id)).toBe('downloading');
  });

  test('deleting while the portal link is still being resolved', async () => {
    // addDownload starts the job synchronously up to the portal request; delete before it answers.
    const d = addDownload(pid, movie() as any);
    expect(removeDownload(d.id)).toBe(true);
    await activeDownloadDone();
    expect(fs.existsSync(path.join(downloadsDir(), `${d.id}.part.mp4`))).toBe(false);
    expect(getDownload(d.id)).toBeNull();
  });

  test('deleting a portal removes its downloads', async () => {
    const other = addPortal(portal, { name: 'Other' });
    sql.run("INSERT INTO vod_items (portal_id, kind, category_id, id, name, cmd) VALUES (?, 'vod', '10', 'm1', 'Movie', '/media/file_5000.mpg')", [other]);
    const d = (await add(movie(), other)).json();
    await until(d.id, 'ready');
    sql.run('DELETE FROM portals WHERE id = ?', [other]);
    expect(getDownload(d.id)).toBeNull();
  });
});
