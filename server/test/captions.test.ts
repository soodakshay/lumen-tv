import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'vitest';
import { buildApp } from '../src/app.ts';
import { captionTiming, captionsIdleTick, chunkEnd, firstPause, parseWhisper, soundStart, stopAllCaptions } from '../src/captions.ts';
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
  for (const k of ['FAKE_FFMPEG', 'FAKE_FFMPEG_ARGS', 'FAKE_FFMPEG_PCM', 'FAKE_FFMPEG_PCM_SECONDS', 'FAKE_WHISPER', 'FAKE_WHISPER_ARGS']) delete process.env[k];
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

/** 16 kHz mono PCM: `level` (square wave amplitude) per second. */
const pcm = (...levels: number[]) => {
  const b = Buffer.alloc(levels.length * 32000);
  levels.forEach((l, s) => {
    for (let i = 0; i < 16000; i++) b.writeInt16LE(i % 40 < 20 ? l : -l, s * 32000 + i * 2);
  });
  return b;
};

describe('chunkEnd (lines are not cut in two)', () => {
  const sec = 32000;
  test('the middle of the quietest 200 ms between 0.7 and 1.3 chunk lengths', () => {
    // A line until 8 s, quiet 8–9 s, the next line from 9 s: cut in the quiet, at its start's side nearest 10 s.
    const p = pcm(...Array(8).fill(3000), 0, ...Array(5).fill(3000));
    expect(chunkEnd(p, 10 * sec) / sec).toBeCloseTo(8.9);
    // Quiet only before 7 s: not a place to cut; the quietest moment in range (here a softer second) is.
    expect(chunkEnd(pcm(...Array(5).fill(3000), 0, 3000, 3000, 3000, 3000, 3000, 1000, 3000, 3000), 10 * sec) / sec).toBeCloseTo(11.1);
  });
  test('steady sound: the chunk length', () => {
    expect(chunkEnd(pcm(...Array(13).fill(3000)), 10 * sec)).toBe(10 * sec);
    expect(chunkEnd(pcm(...Array(13).fill(0)), 10 * sec)).toBe(10 * sec);
  });
});

describe('firstPause (the end of a line, then a pause: transcribed on its own)', () => {
  test('a pause of 1 s or more starting within the first 2 s', () => {
    expect(firstPause(pcm(3000, 0, 0, 3000))).toBe(32000);
    expect(firstPause(pcm(3000, 3000, 0, 3000))).toBe(64000);
    expect(firstPause(pcm(3000, 0))).toBe(32000); // the pause runs to the end
  });
  test('none: later, shorter, or no pause', () => {
    expect(firstPause(pcm(3000, 3000, 3000, 0, 0, 3000))).toBeNull();
    expect(firstPause(pcm(3000, 3000, 3000, 3000))).toBeNull();
    const short = Buffer.concat([pcm(3000), Buffer.alloc(16000), pcm(3000)]); // 0.5 s pause
    expect(firstPause(short)).toBeNull();
  });
});

describe('soundStart (whisper stretches a chunk\'s first line back to its start)', () => {
  test('the first frame with sound, 0.15 s early; null when all is silence or too quiet', () => {
    expect(soundStart(pcm(0, 0, 0, 0, 0, 4000, 4000, 0, 0, 0))).toBeCloseTo(4.85);
    expect(soundStart(pcm(4000, 0))).toBe(0);
    expect(soundStart(pcm(0, 0, 0))).toBeNull();
    expect(soundStart(pcm(50, 80, 0))).toBeNull(); // below -50 dBFS
    expect(soundStart(Buffer.alloc(100))).toBeNull(); // shorter than a frame
  });
  test('steady background louder than a tenth of the loudest sound: no cut', () => {
    expect(soundStart(pcm(600, 600, 600, 5000))).toBe(0);
    expect(soundStart(pcm(300, 300, 300, 5000))).toBeCloseTo(2.85); // quieter background is cut
  });
});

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
    expect(ff).toEqual(['-hide_banner', '-loglevel', 'error', '-ss', '600', '-i', downloadFile('d1'), '-vn', '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1']);
    const w = JSON.parse(fs.readFileSync(whisperArgs, 'utf8'));
    expect(w.slice(0, 2)).toEqual(['-m', config.whisperModel]);
    expect(w.slice(4)).toEqual(['-t', '2', '-l', 'en', '-np']);
    expect(fs.readdirSync(path.dirname(w[3])).filter((f) => f.startsWith(`lumen-cap-${id}`))).toEqual([]); // temp WAVs removed
  });

  test('silent audio is not sent to whisper (it invents lines for silence), but still counts as transcribed', async () => {
    readyDownload();
    process.env.FAKE_FFMPEG_PCM = 'silence';
    process.env.FAKE_FFMPEG_PCM_SECONDS = '20';
    const whisperArgs = path.join(scratch, 'w-silent.json');
    process.env.FAKE_WHISPER_ARGS = whisperArgs;
    const { id } = (await start({ downloadId: 'd1', from: 30 })).json();
    expect(await until(id, 'done')).toMatchObject({ from: 30, at: 50, cues: [] });
    expect(fs.existsSync(whisperArgs)).toBe(false);
  });

  test('a bit of sound before a pause is transcribed on its own; the rest from where its sound starts', async () => {
    readyDownload();
    process.env.FAKE_FFMPEG_PCM = 'bit'; // sound 0–1 s, quiet 1–3 s, sound from 3 s
    process.env.FAKE_FFMPEG_PCM_SECONDS = '12';
    const { id } = (await start({ downloadId: 'd1', from: 100 })).json();
    const done = await until(id, 'done');
    expect(done.at).toBe(112);
    expect(done.cues.map((c: any) => c.text)).toEqual(['Line 1 (1s)', 'Line 1 (9.15s)', 'Line 2 (9.15s)']);
    expect(done.cues.map((c: any) => c.start)).toEqual([100, expect.closeTo(102.85), expect.closeTo(107.85)]);
  });

  test('a short tail (< 0.5 s) is skipped; a negative or missing start means 0', async () => {
    readyDownload();
    process.env.FAKE_FFMPEG_PCM_SECONDS = '0.4';
    const { id } = (await start({ downloadId: 'd1', from: -5 })).json();
    const done = await until(id, 'done');
    expect(done).toMatchObject({ from: 0, at: 0 });
    expect(done.cues).toHaveLength(0);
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
  test('captions read the player\'s stream through this server, never the provider a second time', async () => {
    const runsFile = path.join(scratch, 'sess-runs.jsonl');
    process.env.FAKE_FFMPEG_RUNS = runsFile;
    process.env.FAKE_FFMPEG_PCM_SECONDS = '3';
    sql.run("INSERT OR IGNORE INTO vod_items (portal_id, kind, category_id, id, name, cmd) VALUES (?, 'vod', '10', 'm1', 'Movie', 'ffmpeg http://x/movie.m3u8')", [pid]);
    const played = (await app.inject({ method: 'POST', url: `/api/p/${pid}/play`, payload: { kind: 'vod', id: 'm1' } })).json();
    const { id } = (await start({ sessionId: played.sessionId, from: 12 })).json();
    expect((await until(id, 'done')).cues).toHaveLength(1);
    const runs = fs.readFileSync(runsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
    const caption = runs.find((a) => a.includes('s16le'))!;
    expect(caption[caption.indexOf('-i') + 1]).toBe(`http://127.0.0.1:${config.port}${played.url}`);
    expect(caption).not.toContain('-user_agent');
    expect(caption).not.toContain('-headers');
    expect(caption[caption.indexOf('-ss') + 1]).toBe('12');
    expect(caption[caption.indexOf('-af') + 1]).toBe('aresample=async=1:first_pts=0'); // audio gaps filled: no drift
    expect(caption).not.toContain('-extension_picky');
    expect(caption).not.toContain('-dts_delta_threshold');
    // HLS through the proxy: segment URLs have no .ts extension, which ffmpeg must be told to accept.
    const hls = await createSession({ portalId: pid, upstream: 'http://x/movie.m3u8', headers: {}, live: false });
    const second = (await start({ sessionId: hls.sessionId })).json().id;
    await until(second, 'done');
    const hlsRun = fs.readFileSync(runsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]).filter((a) => a.includes('s16le')).pop()!;
    expect(hlsRun[hlsRun.indexOf('-i') + 1]).toBe(`http://127.0.0.1:${config.port}/stream/${hls.sessionId}/index.m3u8`);
    expect(hlsRun[hlsRun.indexOf('-extension_picky') + 1]).toBe('0');
    // A seek just past a 10 s segment start must not be taken for a timestamp jump (captions were 10 s late).
    expect(hlsRun[hlsRun.indexOf('-dts_delta_threshold') + 1]).toBe('30');

    sql.run("INSERT OR IGNORE INTO channels (portal_id, id, name, cmd) VALUES (?, 'c1', 'News', 'ffmpeg http://localhost/ch/100')", [pid]);
    const live = (await app.inject({ method: 'POST', url: `/api/p/${pid}/play`, payload: { kind: 'live', id: 'c1' } })).json();
    expect((await start({ sessionId: live.sessionId })).json()).toEqual({ error: 'No captions for live TV yet' });
    const gone = await start({ sessionId: 'nope' });
    expect(gone.statusCode).toBe(410);
    expect(gone.json()).toEqual({ error: 'Stream session expired' });
    // Replaced by a stream started elsewhere: 409, so the app doesn't ask for the stream again (and take it back).
    await app.inject({ method: 'POST', url: `/api/p/${pid}/play`, payload: { kind: 'live', id: 'c1' } });
    const replaced = await start({ sessionId: live.sessionId });
    expect(replaced.statusCode).toBe(409);
    expect(replaced.json()).toEqual({ error: 'Another stream started on this portal (the provider allows one at a time).' });
    delete process.env.FAKE_FFMPEG_RUNS;
    stopAllSessions();
  });
});

test('captionInput: converted streams from their local playlist, others through this server; live TV null; unknown sessions 410', async () => {
  const realHost = config.host;
  try {
    const r = await createSession({ portalId: pid, upstream: 'http://x/movie.ts', headers: { 'User-Agent': 'UA' }, live: false, start: 60 });
    expect(r.type).toBe('hls');
    expect(path.basename(captionInput(r.sessionId)!)).toBe('index.m3u8');
    expect(() => captionInput('nope')).toThrow('Stream session expired');
    const file = await createSession({ portalId: pid, upstream: 'http://x/movie.mp4', headers: {}, live: false });
    const local = (host: string) => {
      config.host = host;
      return captionInput(file.sessionId);
    };
    expect(local('0.0.0.0')).toBe(`http://127.0.0.1:${config.port}/stream/${file.sessionId}/file`);
    expect(local('::')).toBe(`http://127.0.0.1:${config.port}/stream/${file.sessionId}/file`);
    expect(local('')).toBe(`http://127.0.0.1:${config.port}/stream/${file.sessionId}/file`);
    expect(local('192.0.2.10')).toBe(`http://192.0.2.10:${config.port}/stream/${file.sessionId}/file`);
    expect(local('::1')).toBe(`http://[::1]:${config.port}/stream/${file.sessionId}/file`);
    config.host = '0.0.0.0';
    const hls = await createSession({ portalId: pid + 1, upstream: 'http://x/movie.m3u8', headers: {}, live: false });
    expect(captionInput(hls.sessionId)).toBe(`http://127.0.0.1:${config.port}/stream/${hls.sessionId}/index.m3u8`);
    const live = await createSession({ portalId: pid, upstream: 'http://x/live.m3u8', headers: {}, live: true });
    expect(captionInput(live.sessionId)).toBeNull();
  } finally {
    config.host = realHost;
    stopAllSessions();
  }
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
