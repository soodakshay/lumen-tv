import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'vitest';
import { buildApp } from '../src/app.ts';
import { captionTiming, captionsIdleTick, parseWhisper, stopAllCaptions } from '../src/captions.ts';
import { config } from '../src/config.ts';
import { captionInput, createSession, stopAllSessions } from '../src/stream.ts';
import { sql } from '../src/db.ts';
import { downloadFile, downloadsDir } from '../src/downloads.ts';
import { addPortal, tmpDir, waitFor } from './helpers/feat-util.ts';
import { startMockPortal } from './helpers/mockPortal.ts';

const portal = await startMockPortal();
const app = await buildApp({ logger: false });
const pid = addPortal(portal);
const scratch = tmpDir();
const realModel = config.whisperModel;
const realWhisper = config.whisperPath;

// A "ready" download whose file exists (the fake ffmpeg ignores the input anyway).
function readyDownload(id = 'd1') {
  fs.mkdirSync(downloadsDir(), { recursive: true });
  fs.writeFileSync(downloadFile(id), 'MP4');
  sql.run(
    "INSERT OR REPLACE INTO downloads (id, portal_id, kind, item_id, title, request, status, created_at) VALUES (?, ?, 'vod', ?, 'Film', '{}', 'ready', 1)",
    [id, pid, `m-${id}`],
  );
}

beforeEach(() => {
  captionTiming.chunkS = 10;
  captionTiming.idleMs = 60_000;
});
afterEach(() => {
  stopAllCaptions();
  for (const k of ['FAKE_FFMPEG', 'FAKE_FFMPEG_ARGS', 'FAKE_FFMPEG_PCM_SECONDS', 'FAKE_WHISPER', 'FAKE_WHISPER_ARGS']) delete process.env[k];
  config.whisperModel = realModel;
  config.whisperPath = realWhisper;
  sql.run('DELETE FROM downloads');
});
afterAll(async () => {
  await app.close();
  await portal.close();
});

const start = (body: unknown) => app.inject({ method: 'POST', url: '/api/captions', payload: body as any });
const poll = async (id: string, after = 0) => (await app.inject(`/api/captions/${id}?after=${after}`)).json();
const until = async (id: string, status: string) => {
  let last: any;
  await waitFor(() => false, 0).catch(() => {});
  for (let i = 0; i < 200; i++) {
    last = await poll(id);
    if (last.status === status) return last;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`captions never ${status}: ${JSON.stringify(last)}`);
};

describe('parseWhisper', () => {
  test('segment lines become cues shifted by the chunk start; markers and blanks are dropped', () => {
    const out = [
      'whisper_init_from_file: loading',
      '[00:00:00.000 --> 00:00:05.040]   Welcome back to Tulsa.',
      '[00:00:05.040 --> 00:00:06.080]   Let\'s get to work.',
      '[00:00:06.080 --> 00:00:08.000]   [BLANK_AUDIO]',
      '[00:00:08.000 --> 00:00:09.000]   (upbeat music)',
      '[00:00:09.000 --> 00:00:10.000]   ',
      '[00:01:00.500 --> 01:00:01.000]   Later',
    ].join('\n');
    expect(parseWhisper(out, 100)).toEqual([
      { start: 100, end: 105.04, text: 'Welcome back to Tulsa.' },
      { start: 105.04, end: 106.08, text: "Let's get to work." },
      { start: 160.5, end: 3701, text: 'Later' },
    ]);
  });
});

describe('captions for a download', () => {
  test('transcribed chunk by chunk from the requested position, then done', async () => {
    readyDownload();
    process.env.FAKE_FFMPEG_PCM_SECONDS = '25';
    const argsFile = path.join(scratch, 'ff-args.json');
    const whisperArgs = path.join(scratch, 'w-args.json');
    process.env.FAKE_FFMPEG_ARGS = argsFile;
    process.env.FAKE_WHISPER_ARGS = whisperArgs;
    expect((await app.inject('/api/captions')).json()).toEqual({ available: true });
    const { id } = (await start({ downloadId: 'd1', from: 600 })).json();
    const done = await until(id, 'done');
    // 25 s of audio = chunks of 10 + 10 + 5 s; one cue per 5 s of each chunk.
    expect(done).toMatchObject({ status: 'done', error: null, from: 600, at: 625 });
    expect(done.cues.map((c: any) => [c.start, c.end, c.text])).toEqual([
      [600, 604, 'Line 1 (10s)'],
      [605, 609, 'Line 2 (10s)'],
      [610, 614, 'Line 1 (10s)'],
      [615, 619, 'Line 2 (10s)'],
      [620, 624, 'Line 1 (5s)'],
    ]);
    expect((await poll(id, 612)).cues.map((c: any) => c.start)).toEqual([610, 615, 620]);
    const ff = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    expect(ff).toEqual(['-hide_banner', '-loglevel', 'error', '-ss', '600', '-i', downloadFile('d1'), '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1']);
    const w = JSON.parse(fs.readFileSync(whisperArgs, 'utf8'));
    expect(w.slice(0, 2)).toEqual(['-m', config.whisperModel]);
    expect(w.slice(4)).toEqual(['-t', '2', '-l', 'en', '-np']);
    expect(fs.readdirSync(path.dirname(w[3])).filter((f) => f.startsWith(`lumen-cap-${id}`))).toEqual([]); // temp WAVs removed
  });

  test('a short tail (< 0.5 s) is skipped; a negative or missing start means 0', async () => {
    readyDownload();
    process.env.FAKE_FFMPEG_PCM_SECONDS = '10.2';
    const { id } = (await start({ downloadId: 'd1', from: -5 })).json();
    const done = await until(id, 'done');
    expect(done).toMatchObject({ from: 0, at: 10 });
    expect(done.cues).toHaveLength(2);
    const second = (await start({ downloadId: 'd1' })).json();
    expect((await until(second.id, 'done')).from).toBe(0);
  });

  test('ffmpeg and whisper failures are reported', async () => {
    readyDownload();
    process.env.FAKE_FFMPEG = 'fail';
    let job = (await start({ downloadId: 'd1' })).json();
    expect((await until(job.id, 'failed')).error).toBe('Could not open input');
    process.env.FAKE_FFMPEG = 'silent-fail';
    job = (await start({ downloadId: 'd1' })).json();
    expect((await until(job.id, 'failed')).error).toBe('ffmpeg stopped (1)');

    delete process.env.FAKE_FFMPEG;
    process.env.FAKE_WHISPER = 'fail';
    job = (await start({ downloadId: 'd1' })).json();
    expect((await until(job.id, 'failed')).error).toBe('error: failed to load model');
    process.env.FAKE_WHISPER = 'silent-fail';
    job = (await start({ downloadId: 'd1' })).json();
    expect((await until(job.id, 'failed')).error).toBe('whisper stopped (3)');
    const realFfmpeg = config.ffmpegPath;
    config.ffmpegPath = path.join(scratch, 'no-ffmpeg');
    job = (await start({ downloadId: 'd1' })).json();
    expect((await until(job.id, 'failed')).error).toBe('ffmpeg stopped (-2)');
    config.ffmpegPath = realFfmpeg;
    config.whisperPath = path.join(scratch, 'no-whisper');
    job = (await start({ downloadId: 'd1' })).json();
    expect((await until(job.id, 'failed')).error).toMatch(/^Could not start whisper: spawn .*ENOENT/);
  });

  test('one job at a time; stopping, idling out and unknown ids', async () => {
    readyDownload();
    process.env.FAKE_FFMPEG = 'slow';
    const a = (await start({ downloadId: 'd1' })).json();
    const b = (await start({ downloadId: 'd1', from: 30 })).json();
    expect((await app.inject(`/api/captions/${a.id}`)).statusCode).toBe(404); // replaced
    expect((await poll(b.id)).status).toBe('running');
    expect((await app.inject({ method: 'DELETE', url: `/api/captions/${b.id}` })).json()).toEqual({ ok: true });
    expect((await app.inject({ method: 'DELETE', url: `/api/captions/${b.id}` })).statusCode).toBe(404);

    const c = (await start({ downloadId: 'd1' })).json();
    captionsIdleTick(Date.now() + 30_000);
    expect((await poll(c.id)).status).toBe('running');
    captionsIdleTick(Date.now() + 61_000);
    expect((await app.inject(`/api/captions/${c.id}`)).json()).toEqual({ error: 'Captions stopped' });
  });

  test('stopping while whisper works', async () => {
    readyDownload();
    process.env.FAKE_WHISPER = 'slow';
    const { id } = (await start({ downloadId: 'd1' })).json();
    await new Promise((r) => setTimeout(r, 300));
    stopAllCaptions();
    expect((await app.inject(`/api/captions/${id}`)).statusCode).toBe(404);
  });
});

describe('captions for a play session', () => {
  test('VOD sessions read the provider link with its headers; live TV is refused', async () => {
    const argsFile = path.join(scratch, 'sess-args.json');
    process.env.FAKE_FFMPEG_ARGS = argsFile;
    process.env.FAKE_FFMPEG_PCM_SECONDS = '3';
    sql.run("INSERT OR IGNORE INTO vod_items (portal_id, kind, category_id, id, name, cmd) VALUES (?, 'vod', '10', 'm1', 'Movie', 'ffmpeg http://x/movie.m3u8')", [pid]);
    const play = (await app.inject({ method: 'POST', url: `/api/p/${pid}/play`, payload: { kind: 'vod', id: 'm1' } })).json();
    const { id } = (await start({ sessionId: play.sessionId, from: 12 })).json();
    expect((await until(id, 'done')).cues).toHaveLength(1);
    const ff = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    expect(ff[3]).toBe('-user_agent');
    expect(ff).toContain('-headers');
    expect(ff[ff.indexOf('-ss') + 1]).toBe('12');

    sql.run("INSERT OR IGNORE INTO channels (portal_id, id, name, cmd) VALUES (?, 'c1', 'News', 'ffmpeg http://localhost/ch/100')", [pid]);
    const live = (await app.inject({ method: 'POST', url: `/api/p/${pid}/play`, payload: { kind: 'live', id: 'c1' } })).json();
    expect((await start({ sessionId: live.sessionId })).json()).toEqual({ error: 'No captions for this stream (live TV is not supported yet)' });
    expect((await start({ sessionId: 'nope' })).statusCode).toBe(404);
  });
});

test('a VOD stream remuxed on the server is read from its local playlist (no second provider stream)', async () => {
  const r = await createSession({ portalId: pid, upstream: 'http://x/movie.ts', headers: { 'User-Agent': 'UA' }, live: false, start: 60 });
  expect(r.type).toBe('hls');
  const input = captionInput(r.sessionId)!;
  expect(input.headers).toEqual({});
  expect(path.basename(input.input)).toBe('index.m3u8');
  expect(captionInput('nope')).toBeNull();
  stopAllSessions();
});

describe('requests that are refused', () => {
  test('no model installed, unknown or unfinished downloads, empty body', async () => {
    expect((await start({})).json()).toEqual({ error: 'downloadId or sessionId is required' });
    expect((await app.inject({ method: 'POST', url: '/api/captions' })).statusCode).toBe(400);
    expect((await start({ downloadId: 'nope' })).json()).toEqual({ error: 'Download not found' });
    config.whisperModel = path.join(scratch, 'missing.bin');
    expect((await app.inject('/api/captions')).json()).toEqual({ available: false });
    const res = await start({ downloadId: 'd1' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'Live captions are not installed on this server' });
  });
});
