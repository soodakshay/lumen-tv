import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'vitest';
import { buildApp } from '../src/app.ts';
import { setSetting, sql } from '../src/db.ts';
import {
  activeDownloadDone,
  addDownload,
  downloadFile,
  downloadLimits,
  downloadsDir,
  getDownload,
  initDownloads,
  retryDownload,
  stopDownloads,
} from '../src/downloads.ts';
import { nowSec } from '../src/http.ts';
import { addRecording, initRecordings, recordingTick, recordingTiming, stopRecording, stopRecordings } from '../src/recordings.ts';
import { addPortal, tmpDir, waitFor } from './helpers/feat-util.ts';
import { defaultState, startMockPortal } from './helpers/mockPortal.ts';

const portal = await startMockPortal();
const app = await buildApp({ logger: false });
const scratch = tmpDir();
const pid = addPortal(portal);
sql.run("INSERT INTO channels (portal_id, id, name, cmd) VALUES (?, '100', 'News', 'ffmpeg http://localhost/ch/100')", [pid]);
sql.run("INSERT INTO vod_items (portal_id, kind, category_id, id, name, cmd) VALUES (?, 'vod', '10', 'm1', 'Movie', '/media/file_5000.mpg')", [pid]);

const ENV = ['FAKE_FFMPEG', 'FAKE_FFMPEG_REC', 'FAKE_FFMPEG_RUNS', 'FAKE_FFMPEG_PAUSE'];
let runsFile = '';
const runs = () => (fs.existsSync(runsFile) ? fs.readFileSync(runsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]) : []);
const pieceRuns = () => runs().filter((a) => a.includes('mpegts'));
const status = (id: string) => getDownload(id)?.status;

beforeEach(() => {
  Object.assign(portal.state, defaultState(portal.base));
  downloadLimits.minFreeBytes = 0;
  downloadLimits.progressEveryMs = 0;
  downloadLimits.stallMs = 60_000;
  downloadLimits.attempts = 1;
  recordingTiming.reconnectMs = 300;
  setSetting('downloadConcurrency', 1);
  setSetting('downloadWindow', null);
  runsFile = path.join(scratch, `runs-${Math.random().toString(36).slice(2)}.log`);
  process.env.FAKE_FFMPEG_RUNS = runsFile;
  initDownloads();
});
afterEach(async () => {
  stopRecordings();
  stopDownloads();
  await activeDownloadDone();
  sql.run('DELETE FROM downloads');
  fs.rmSync(downloadsDir(), { recursive: true, force: true });
  for (const k of ENV) delete process.env[k];
});
afterAll(async () => {
  await app.close();
  await portal.close();
});

const rec = (start: number, end: number, extra: Record<string, unknown> = {}) =>
  addRecording(pid, { channelId: '100', start, end, title: 'Evening News', subtitle: 'News · 20:00', poster: '/logo.png', ...extra });

describe('scheduling', () => {
  test('a future program waits, then records in pieces until the end and is joined into an MP4', async () => {
    const now = nowSec();
    const r = rec(now + 100, now + 103);
    expect(r).toMatchObject({ kind: 'recording', status: 'scheduled', title: 'Evening News', startAt: now + 100, endAt: now + 103, duration: 3, itemId: `100:${now + 100}`, request: { kind: 'live', id: '100' } });
    recordingTick(now + 50);
    expect(status(r.id)).toBe('scheduled');
    // Its time comes (moved to now for the test).
    sql.run('UPDATE downloads SET start_at = ?, end_at = ? WHERE id = ?', [nowSec(), nowSec() + 4, r.id]);
    recordingTick();
    expect(status(r.id)).toBe('downloading');
    await waitFor(() => status(r.id) === 'ready', 15_000, 'recording ready');
    const done = getDownload(r.id)!;
    expect(done).toMatchObject({ progress: 1, error: null, bytes: fs.statSync(downloadFile(r.id)).size });
    // The fake provider stream ends at once, so it reconnected: several pieces, each for the time left.
    const pieces = pieceRuns();
    expect(pieces.length).toBeGreaterThan(1);
    const at = (a: string[], f: string) => a[a.indexOf(f) + 1];
    expect(Number(at(pieces[0], '-t'))).toBeGreaterThan(2);
    expect(pieces[0]).toEqual(expect.arrayContaining(['-reconnect_streamed', '1', '-map', '0:a?', '-f', 'mpegts']));
    expect(pieces.map((a) => path.basename(a.at(-1)!))).toEqual(pieces.map((_, i) => `${r.id}.rec${i}.ts`));
    const join = runs().find((a) => a.includes('concat'))!;
    expect(join).toEqual(expect.arrayContaining(['-f', 'concat', '-safe', '0', '-c', 'copy', '-movflags', '+faststart']));
    expect(fs.readdirSync(downloadsDir())).toEqual([`${r.id}.mp4`]); // pieces and the list are gone
    expect(portal.requests.filter((q) => q.query.action === 'create_link').length).toBe(pieces.length);
  });

  test('a start in the past starts now; Stop keeps what was recorded; Stop again is a no-op', async () => {
    process.env.FAKE_FFMPEG_REC = 'hang';
    const r = rec(nowSec() - 600, nowSec() + 600);
    expect(r.startAt).toBeGreaterThanOrEqual(nowSec() - 1);
    await waitFor(() => pieceRuns().length === 1 && fs.existsSync(path.join(downloadsDir(), `${r.id}.rec0.ts`)), 5000, 'recording');
    await waitFor(() => getDownload(r.id)!.progress !== null, 5000, 'progress');
    expect(getDownload(r.id)!.bytes).toBe(500);
    const res = await app.inject({ method: 'POST', url: `/api/downloads/${r.id}/stop` });
    expect(res.json().download).toMatchObject({ id: r.id });
    await waitFor(() => status(r.id) === 'ready', 5000, 'ready');
    expect(stopRecording(r.id)).toMatchObject({ status: 'ready' });
  });

  test('stopped before anything arrived: nothing was recorded', async () => {
    process.env.FAKE_FFMPEG_REC = 'hang';
    const r = rec(nowSec(), nowSec() + 600);
    stopRecording(r.id); // still asking the portal for the link
    await waitFor(() => status(r.id) === 'failed', 5000, 'failed');
    expect(getDownload(r.id)!.error).toBe('Nothing was recorded');
    expect(pieceRuns()).toEqual([]);
  });

  test('timer: initRecordings starts what is due', async () => {
    recordingTiming.tickMs = 50;
    const r = rec(nowSec() + 1, nowSec() + 3);
    initRecordings();
    await waitFor(() => status(r.id) !== 'scheduled', 5000, 'started by the timer');
    recordingTiming.tickMs = 10_000;
  });

  test('cancelling a scheduled recording deletes it; unknown ids and downloads are not recordings', async () => {
    const r = rec(nowSec() + 1000, nowSec() + 2000);
    fs.writeFileSync(path.join(downloadsDir(), `${r.id}.rec0.ts`), 'old');
    expect((await app.inject({ method: 'POST', url: `/api/downloads/${r.id}/stop` })).json()).toEqual({ download: null });
    expect(getDownload(r.id)).toBeNull();
    expect(fs.readdirSync(downloadsDir())).toEqual([]);
    const missing = await app.inject({ method: 'POST', url: '/api/downloads/nope/stop' });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: 'Recording not found' });
    process.env.FAKE_FFMPEG_PAUSE = path.join(scratch, 'never');
    const d = addDownload(pid, { request: { kind: 'vod', id: 'm1' }, itemId: 'm1', title: 'Movie' });
    expect(() => stopRecording(d.id)).toThrow('Recording not found');
  });
});

describe('requests', () => {
  test('validated; the same program twice is one recording; a failed one can be scheduled again', async () => {
    const now = nowSec();
    const post = (body: unknown, p: number | string = pid) => app.inject({ method: 'POST', url: `/api/p/${p}/recordings`, payload: body as any });
    expect((await post({ channelId: '100', start: now + 10, end: now + 5, title: 'X' })).json()).toEqual({ error: 'end must be after start (and in the future)' });
    expect((await post({ channelId: '100', start: now - 100, end: now - 10, title: 'X' })).statusCode).toBe(400);
    expect((await post({ channelId: '100', start: 'x', end: now + 10, title: 'X' })).statusCode).toBe(400);
    expect((await post({ channelId: '100', start: now, end: now + 9 * 3600, title: 'X' })).json()).toEqual({ error: 'A recording can be at most 8 hours' });
    expect((await post({ channelId: '100', start: now, end: now + 60, title: ' ' })).json()).toEqual({ error: 'channelId and title are required' });
    expect((await app.inject({ method: 'POST', url: `/api/p/${pid}/recordings` })).statusCode).toBe(400);
    expect((await post({ channelId: '100', start: now, end: now + 60 })).statusCode).toBe(400);
    expect((await post({ channelId: 'zz', start: now + 10, end: now + 60, title: 'X' })).json()).toEqual({ error: 'Channel not found' });
    expect((await post({ channelId: '100', start: now + 10, end: now + 60, title: 'X' }, 999)).json()).toEqual({ error: 'Portal not found' });

    const a = (await post({ channelId: '100', start: now + 10, end: now + 60, title: 'X' })).json();
    expect((await post({ channelId: '100', start: now + 10, end: now + 60, title: 'X' })).json().id).toBe(a.id);
    sql.run("UPDATE downloads SET status = 'failed' WHERE id = ?", [a.id]);
    const again = (await post({ channelId: '100', start: now + 10, end: now + 60, title: 'X' })).json();
    expect(again.id).not.toBe(a.id);
    expect(again.status).toBe('scheduled');
    expect(() => retryDownload(again.id)).toThrow("A recording can't be retried: the program has aired");
  });

  test('refused when the disk is at the reserve', () => {
    downloadLimits.minFreeBytes = Number.MAX_SAFE_INTEGER;
    expect(() => rec(nowSec() + 10, nowSec() + 60)).toThrow(/Not enough free space/);
  });
});

describe('failures', () => {
  test('nothing recorded: the provider refused, or sent nothing', async () => {
    recordingTiming.reconnectMs = 50;
    process.env.FAKE_FFMPEG_REC = 'fail';
    const a = rec(nowSec(), nowSec() + 3);
    await waitFor(() => status(a.id) === 'failed', 10_000, 'failed');
    expect(getDownload(a.id)!.error).toBe("The provider didn't open the stream (Server returned 403 Forbidden (access denied)).");
    process.env.FAKE_FFMPEG_REC = 'empty';
    const b = rec(nowSec(), nowSec() + 3, { title: 'Other', channelId: '100', start: nowSec() + 0.5 });
    await waitFor(() => status(b.id) === 'failed', 10_000, 'failed');
    expect(getDownload(b.id)!.error).toBe('Nothing was recorded');
  });

  test('the disk filling up stops it and keeps what was recorded', async () => {
    process.env.FAKE_FFMPEG_REC = 'hang';
    downloadLimits.stallMs = 400; // the watchdog checks every stallMs / 4
    const r = rec(nowSec(), nowSec() + 600);
    await waitFor(() => fs.existsSync(path.join(downloadsDir(), `${r.id}.rec0.ts`)), 10_000, 'piece');
    downloadLimits.minFreeBytes = Number.MAX_SAFE_INTEGER;
    await waitFor(() => status(r.id) !== 'downloading', 10_000, 'stopped');
    expect(status(r.id)).toBe('failed'); // the join refuses too (disk), so it shows why
    expect(getDownload(r.id)!.error).toMatch(/Stopped: the server is down to/);
  });

  test('a failed join', async () => {
    process.env.FAKE_FFMPEG = 'fail'; // pieces use FAKE_FFMPEG_REC (ok); the MP4 join fails
    const r = rec(nowSec(), nowSec() + 3);
    await waitFor(() => status(r.id) === 'failed', 10_000, 'failed');
    expect(getDownload(r.id)!.error).toBe('Input/output error Server returned 404 Not Found');
  });
});

describe('sharing the provider with downloads', () => {
  test('a recording pauses the running download (back to the queue), which resumes afterwards', async () => {
    const pause = path.join(scratch, 'pause');
    fs.writeFileSync(pause, '');
    process.env.FAKE_FFMPEG_PAUSE = pause;
    const d = addDownload(pid, { request: { kind: 'vod', id: 'm1' }, itemId: 'm1', title: 'Movie' });
    await waitFor(() => status(d.id) === 'downloading' && runs().some((a) => a.at(-1)!.endsWith('.part.mp4')), 5000, 'downloading');
    process.env.FAKE_FFMPEG_REC = 'hang';
    const r = rec(nowSec(), nowSec() + 600);
    expect(getDownload(d.id)).toMatchObject({ status: 'queued', error: 'Paused for a recording' });
    expect(status(r.id)).toBe('downloading');
    fs.rmSync(pause);
    await waitFor(() => fs.existsSync(path.join(downloadsDir(), `${r.id}.rec0.ts`)), 10_000, 'piece');
    stopRecording(r.id);
    await waitFor(() => status(r.id) === 'ready' && status(d.id) === 'ready', 10_000, 'both done');
  });

  test('no pause when there is room; Stop during the join is ignored', async () => {
    setSetting('downloadConcurrency', 2);
    const pause = path.join(scratch, 'pause2');
    fs.writeFileSync(pause, '');
    process.env.FAKE_FFMPEG_PAUSE = pause;
    const d = addDownload(pid, { request: { kind: 'vod', id: 'm1' }, itemId: 'm1', title: 'Movie' });
    await waitFor(() => status(d.id) === 'downloading', 5000, 'downloading');
    process.env.FAKE_FFMPEG_REC = 'hang';
    const r = rec(nowSec(), nowSec() + 600);
    expect(status(d.id)).toBe('downloading');
    await waitFor(() => fs.existsSync(path.join(downloadsDir(), `${r.id}.rec0.ts`)), 10_000, 'piece');
    stopRecording(r.id);
    await waitFor(() => runs().some((a) => a.includes('concat')), 5000, 'joining');
    expect(stopRecording(r.id)).toMatchObject({ status: 'downloading' }); // joining: Stop does nothing
    fs.rmSync(pause);
    await waitFor(() => status(r.id) === 'ready' && status(d.id) === 'ready', 10_000, 'both done');
  });
});

test('deleting a recording while it records or joins throws it all away', async () => {
  process.env.FAKE_FFMPEG_REC = 'hang';
  const a = rec(nowSec(), nowSec() + 600);
  await waitFor(() => fs.existsSync(path.join(downloadsDir(), `${a.id}.rec0.ts`)), 10_000, 'piece');
  expect((await app.inject({ method: 'DELETE', url: `/api/downloads/${a.id}` })).json()).toEqual({ ok: true });
  await activeDownloadDone();
  expect(fs.readdirSync(downloadsDir())).toEqual([]);

  const pause = path.join(scratch, 'pause3');
  fs.writeFileSync(pause, '');
  process.env.FAKE_FFMPEG_PAUSE = pause;
  const b = rec(nowSec(), nowSec() + 600, { title: 'B', start: nowSec() + 0.5 });
  await waitFor(() => fs.existsSync(path.join(downloadsDir(), `${b.id}.rec0.ts`)), 10_000, 'piece');
  stopRecording(b.id);
  await waitFor(() => runs().some((r) => r.includes('concat')), 5000, 'joining');
  expect((await app.inject({ method: 'DELETE', url: `/api/downloads/${b.id}` })).json()).toEqual({ ok: true });
  fs.rmSync(pause);
  await activeDownloadDone();
  expect(getDownload(b.id)).toBeNull();
  expect(fs.readdirSync(downloadsDir()).filter((f) => !f.endsWith('.part.mp4'))).toEqual([]);
});

describe('server restarts', () => {
  test('an interrupted recording keeps its pieces and carries on; one whose time passed is finished; stray pieces are removed', async () => {
    process.env.FAKE_FFMPEG_REC = 'hang';
    const r = rec(nowSec(), nowSec() + 600);
    await waitFor(() => fs.existsSync(path.join(downloadsDir(), `${r.id}.rec0.ts`)), 10_000, 'piece');
    stopDownloads(); // shutdown: abandoned, not finished
    await activeDownloadDone();
    expect(status(r.id)).toBe('downloading');
    fs.writeFileSync(path.join(downloadsDir(), 'gone.rec0.ts'), 'x');
    sql.run('UPDATE downloads SET end_at = ? WHERE id = ?', [nowSec() - 5, r.id]);
    initDownloads();
    expect(status(r.id)).toBe('scheduled');
    expect(fs.readdirSync(downloadsDir()).sort()).toEqual([`${r.id}.rec0.ts`]);
    recordingTick();
    await waitFor(() => status(r.id) === 'ready', 15_000, 'finished from its piece');
    expect(pieceRuns()).toHaveLength(1); // nothing more was recorded
  });
});
