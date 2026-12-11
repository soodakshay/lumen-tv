import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { config } from '../src/config.ts';
import { STB_UA } from '../src/stalker.ts';
import { cleanupTick, createSession, hasFfmpeg, resetFfmpegCheck, sessionTracks, stopAllSessions, streamTiming, upstreamLimits } from '../src/stream.ts';
import { fixLimits } from '../src/tsfix.ts';
import { closedPortUrl, startUpstream, tmpDir, waitFor } from './helpers/feat-util.ts';
import { startMockPortal } from './helpers/mockPortal.ts';
import { AUDIO_PID, laggingStream, pesTimes, VIDEO_PID } from './helpers/ts.ts';

const realFfmpeg = config.ffmpegPath;
const portal = await startMockPortal();
const app = await buildApp({ logger: false });
const scratch = tmpDir();
const headers = { 'User-Agent': STB_UA, 'X-User-Agent': 'Model: MAG250; Link: WiFi', Cookie: 'mac=x' };

let slowClosed = false;
/** /flaky.m3u8 answers 404 this many more times, then serves a playlist. */
let flakyLeft = 0;
/** Requests per path (provider-like routes below). */
let hits: Record<string, number> = {};
/** /late-first.m3u8: its first (slow) try has answered. */
let lateAnswered = false;
/** /hang-once/*: paths that already hung once. */
const hungOnce = new Set<string>();
/** /tok/m<n>.mp4 links up to this n have expired (403); tokStatus, when set, is what they all answer. */
let expiredUpTo = 0;
let tokStatus = 0;
let issued = 0;
const VOD = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg1.ts\n#EXTINF:4,\nseg2.ts\n#EXT-X-ENDLIST\n';
/** /lag/*: a stream packaged like the real provider's (video lagging 15 s: audio 2.5 segments after its picture), and one without lag. */
const LAG = 15 * 90_000;
const lagging = laggingStream({ count: 8, per: 6, lag: LAG });
const plainTs = laggingStream({ count: 2, per: 3, lag: 0 });
const lagList = (lines: string[]) => `#EXTM3U\n#EXT-X-TARGETDURATION:6\n${lines.map((l) => `#EXTINF:6,\n${l}\n`).join('')}#EXT-X-ENDLIST\n`;
const lagPlaylists: Record<string, string> = {
  '/lag/index.m3u8': lagList(lagging.segments.map((_, n) => `s${n}.ts`)),
  '/lag/broken.m3u8': lagList(['s0.ts', 's1.ts', 's2.ts', 'bad3.ts', 's4.ts']),
  '/lag/plain.m3u8': lagList(['p0.ts', 'p1.ts']),
  '/lag/byterange.m3u8': lagList([`#EXT-X-BYTERANGE:${lagging.segments[0].length}@0\ns0.ts`, `#EXT-X-BYTERANGE:188@0\ns0.ts`]),
};
/** Upstream for edge cases: echoes request headers and serves odd responses. */
const upstream = await startUpstream((req, res) => {
  const u = new URL(req.url!, 'http://x');
  hits[u.pathname] = (hits[u.pathname] ?? 0) + 1;
  // Like a flaky provider: requests that never get an answer.
  if (u.pathname === '/hang.m3u8') return;
  if (u.pathname.startsWith('/hang-once/') && !hungOnce.has(u.pathname)) return void hungOnce.add(u.pathname);
  // The first try answers slowly but properly; later tries are refused at once (a second connection).
  if (u.pathname === '/slow-ok.m3u8') {
    if (hits[u.pathname] > 1) return void res.writeHead(403).end('one connection only');
    return void setTimeout(() => res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end('#EXTM3U\n#EXTINF:2,\nseg.ts\n'), 300);
  }
  // The first try never answers; later ones are refused.
  if (u.pathname === '/hang-then-403.m3u8') {
    if (hits[u.pathname] > 1) res.writeHead(403).end('no');
    return;
  }
  if (u.pathname === '/late-first.m3u8') {
    // The first try answers after the second (which answers at once).
    const first = hits[u.pathname] === 1;
    return void setTimeout(
      () => {
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
        res.end('#EXTM3U\n#EXTINF:2,\nseg.ts\n');
        if (first) lateAnswered = true;
      },
      first ? 300 : 0,
    );
  }
  if (u.pathname === '/hang-once/live.m3u8' || u.pathname === '/hang-once/hedge.m3u8') {
    res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
    return res.end('#EXTM3U\n#EXTINF:2,\nseg.ts\n');
  }
  // A single-use play link (like a play_token): the first request is redirected, later ones refused.
  if (u.pathname.startsWith('/once/')) {
    res.writeHead(hits[u.pathname] === 1 ? 302 : 403, hits[u.pathname] === 1 ? { location: `/tok/${u.pathname.slice(6)}` } : {});
    return res.end();
  }
  // A reusable play link that gives a new token link each time.
  if (u.pathname === '/multi/movie.mp4') {
    res.writeHead(302, { location: `/tok/m${++issued}.mp4` });
    return res.end();
  }
  if (u.pathname === '/multi/event.m3u8') {
    res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
    return res.end('#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXTINF:4,\nseg1.ts\n');
  }
  if (/^\/tok\/m\d+\.mp4$/.test(u.pathname)) {
    const n = Number(u.pathname.match(/\d+/)![0]);
    const status = tokStatus || (n <= expiredUpTo ? 403 : 200);
    res.writeHead(status, { 'content-type': 'video/mp4' });
    return res.end(status === 200 ? `movie ${n}` : 'no');
  }
  if (u.pathname === '/tok/slow-once.m3u8' && !hungOnce.has(u.pathname)) return void hungOnce.add(u.pathname);
  if (u.pathname === '/tok/vod.m3u8' || u.pathname === '/tok/both.m3u8' || u.pathname === '/tok/slow-once.m3u8') {
    res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
    return res.end(VOD);
  }
  if (/^\/tok\/seg\d\.ts$/.test(u.pathname)) {
    res.writeHead(200, { 'content-type': 'video/mp2t' });
    return res.end(`SEG${u.pathname[8]}`);
  }
  if (u.pathname === '/tok/notype.ts') {
    res.writeHead(200);
    return res.end('RAW');
  }
  if (u.pathname === '/tok/bad.ts') {
    res.writeHead(500);
    return res.end('boom');
  }
  if (u.pathname === '/tok/stall.ts') {
    res.writeHead(200, { 'content-type': 'video/mp2t' });
    return void res.write('part');
  }
  if (u.pathname === '/tok/variant') {
    res.writeHead(200, { 'content-type': 'application/x-mpegurl' });
    return res.end('#EXTM3U\n#EXTINF:4,\nseg1.ts\n#EXT-X-ENDLIST\n');
  }
  if (lagPlaylists[u.pathname]) {
    res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
    return res.end(lagPlaylists[u.pathname]);
  }
  const lagSeg = /^\/lag\/([sp])(\d)\.ts$/.exec(u.pathname);
  if (lagSeg) {
    res.writeHead(200, { 'content-type': 'video/mp2t' });
    return res.end((lagSeg[1] === 's' ? lagging : plainTs).segments[Number(lagSeg[2])]);
  }
  if (u.pathname === '/lag/bad3.ts') {
    res.writeHead(500);
    return res.end('boom');
  }
  if (u.pathname === '/empty') {
    res.writeHead(204, { etag: '"e1"', 'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT' });
    return res.end();
  }
  if (u.pathname === '/flaky.m3u8') {
    if (flakyLeft-- > 0) {
      res.writeHead(404);
      return res.end('not yet');
    }
    res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
    return res.end('#EXTM3U\n#EXTINF:2,\nseg.ts\n');
  }
  if (u.pathname === '/down.m3u8') {
    res.writeHead(503);
    return res.end('busy');
  }
  if (u.pathname === '/plain.m3u8') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('#EXTM3U\r\n#EXTINF:2,\r\nhttp://cdn.example/a.ts\r\n');
  }
  if (u.pathname === '/echo') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ range: req.headers.range ?? null, ua: req.headers['user-agent'] }));
  }
  if (u.pathname === '/nested') {
    res.writeHead(200, { 'content-type': 'audio/mpegurl' });
    return res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow/index.m3u8');
  }
  if (u.pathname === '/notype') {
    res.writeHead(200);
    return res.end('raw');
  }
  if (u.pathname === '/slow') {
    res.writeHead(200, { 'content-type': 'video/mp2t' });
    res.write('first');
    req.on('close', () => (slowClosed = true));
    return;
  }
  if (u.pathname === '/partial') {
    res.writeHead(206, { 'content-type': 'video/mp2t', 'content-range': 'bytes 0-1/2' });
    return res.end('ab');
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('nope');
});

afterEach(() => {
  stopAllSessions();
  Object.assign(upstreamLimits, { hedgeMs: 2000, answerMs: 10_000, tries: 3, segmentMs: 60_000, cacheLimitBytes: 1.5e9 });
  hits = {};
  expiredUpTo = tokStatus = 0;
  delete process.env.FAKE_FFMPEG;
  delete process.env.FAKE_FFMPEG_ARGS;
  delete process.env.FAKE_FFMPEG_AUDIO;
  delete process.env.FAKE_FFMPEG_RUNS;
  config.ffmpegPath = realFfmpeg;
  vi.restoreAllMocks();
  vi.useRealTimers();
});
afterAll(async () => {
  await app.close();
  await upstream.close();
  await portal.close();
  fs.rmSync(scratch, { recursive: true, force: true });
});

const enc = (u: string) => Buffer.from(u).toString('base64url');
const get = (url: string, h: Record<string, string> = {}) => app.inject({ method: 'GET', url, headers: h });
let pidSeq = 1000;
const nextPid = () => ++pidSeq;

async function withoutFfmpeg<T>(fn: () => Promise<T>): Promise<T> {
  config.ffmpegPath = path.join(scratch, 'missing-ffmpeg');
  resetFfmpegCheck();
  try {
    return await fn();
  } finally {
    config.ffmpegPath = realFfmpeg;
    resetFfmpegCheck();
  }
}

describe('hasFfmpeg', () => {
  test('probes once and caches the result', async () => {
    resetFfmpegCheck();
    const p = hasFfmpeg();
    expect(hasFfmpeg()).toBe(p);
    expect(await p).toBe(true);
  });

  test('missing binary or failing -version means no ffmpeg', async () => {
    await withoutFfmpeg(async () => expect(await hasFfmpeg()).toBe(false));
    process.env.FAKE_FFMPEG = 'no-version';
    resetFfmpegCheck();
    expect(await hasFfmpeg()).toBe(false);
    delete process.env.FAKE_FFMPEG;
    resetFfmpegCheck();
    expect(await hasFfmpeg()).toBe(true);
  });
});

describe('createSession mode detection', () => {
  test('HLS by extension or ?extension=m3u8', async () => {
    const a = await createSession({ portalId: nextPid(), upstream: `${portal.base}/live/hls/1.m3u8`, headers, live: true, start: 7.9 });
    expect(a).toEqual({ sessionId: a.sessionId, url: `/stream/${a.sessionId}/index.m3u8`, type: 'hls', offset: 0, seek: 7 });
    const b = await createSession({ portalId: nextPid(), upstream: `${portal.base}/play?extension=M3U8`, headers, live: false });
    expect(b).toMatchObject({ type: 'hls', offset: 0, seek: 0 });
    const c = await createSession({ portalId: nextPid(), upstream: `${portal.base}/x.M3U`, headers, live: false, start: -5 });
    expect(c).toMatchObject({ type: 'hls', seek: 0 });
  });

  test('VOD mp4/m4v/mov is a byte-range file proxy', async () => {
    for (const ext of ['mp4', 'm4v', 'MOV']) {
      const r = await createSession({ portalId: nextPid(), upstream: `${portal.base}/movie/a.${ext}`, headers, live: false, start: 42 });
      expect(r).toEqual({ sessionId: r.sessionId, url: `/stream/${r.sessionId}/file`, type: 'file', offset: 0, seek: 42 });
    }
  });

  test('anything else is remuxed when ffmpeg exists (offset = start)', async () => {
    const live = await createSession({ portalId: nextPid(), upstream: `${portal.base}/movie/a.mp4`, headers, live: true });
    expect(live).toEqual({ sessionId: live.sessionId, url: `/stream/${live.sessionId}/index.m3u8`, type: 'hls', offset: 0, seek: 0 });
    const vod = await createSession({ portalId: nextPid(), upstream: `${portal.base}/movie/a.mkv`, headers, live: false, start: 30 });
    expect(vod).toMatchObject({ type: 'hls', offset: 30, seek: 0 });
  });

  test('without ffmpeg: live → raw TS, VOD → file', async () => {
    await withoutFfmpeg(async () => {
      const live = await createSession({ portalId: nextPid(), upstream: `${portal.base}/live/ts/1`, headers, live: true, start: 10 });
      expect(live).toEqual({ sessionId: live.sessionId, url: `/stream/${live.sessionId}/live.ts`, type: 'ts', offset: 0, seek: 0 });
      const vod = await createSession({ portalId: nextPid(), upstream: `${portal.base}/movie/a.mkv`, headers, live: false, start: 10 });
      expect(vod).toMatchObject({ type: 'file', seek: 10 });
    });
  });

  test('starting a session ends the same portal’s previous session only', async () => {
    const pid = nextPid();
    const other = await createSession({ portalId: nextPid(), upstream: `${portal.base}/movie/b.mp4`, headers, live: false });
    const first = await createSession({ portalId: pid, upstream: `${portal.base}/movie/a.mp4`, headers, live: false });
    const second = await createSession({ portalId: pid, upstream: `${portal.base}/movie/a.mp4`, headers, live: false });
    expect(second.sessionId).not.toBe(first.sessionId);
    // The replaced one says so (409), so the player doesn't take the stream back; unknown ones are 410.
    const replaced = await get(first.url);
    expect(replaced.statusCode).toBe(409);
    expect(replaced.json()).toEqual({ error: 'Another stream started on this portal (the provider allows one at a time).' });
    expect((await get(second.url)).statusCode).toBe(200);
    expect((await get(other.url)).statusCode).toBe(200);
    expect((await get(`/stream/unknown-session/file`)).statusCode).toBe(410);
  });

  test('the player can ask whether its session is still there: ok, 409 replaced, 410 unknown (server restarted)', async () => {
    const pid = nextPid();
    const first = await createSession({ portalId: pid, upstream: `${portal.base}/movie/a.mp4`, headers, live: false });
    expect((await get(`/api/streams/${first.sessionId}`)).json()).toEqual({ ok: true });
    await createSession({ portalId: pid, upstream: `${portal.base}/movie/a.mp4`, headers, live: false });
    expect((await get(`/api/streams/${first.sessionId}`)).statusCode).toBe(409);
    const gone = await get('/api/streams/never-was');
    expect(gone.statusCode).toBe(410);
    expect(gone.json()).toEqual({ error: 'Stream session expired' });
    // Only the latest 100 replaced sessions are remembered.
    const ids = [first.sessionId];
    for (let i = 0; i < 101; i++) ids.push((await createSession({ portalId: pid, upstream: `${portal.base}/movie/a.mp4`, headers, live: false })).sessionId);
    expect((await get(`/api/streams/${ids[0]}`)).statusCode).toBe(410);
    expect((await get(`/api/streams/${ids[1]}`)).statusCode).toBe(409);
    expect((await get(`/api/streams/${ids[100]}`)).statusCode).toBe(409);
  });
});

describe('first playlist retry (provider not ready yet)', () => {
  afterEach(() => {
    streamTiming.firstPlaylistRetryMs = [];
  });

  test('a 404 on the first playlist is retried until it works', async () => {
    streamTiming.firstPlaylistRetryMs = [1, 1, 1];
    flakyLeft = 2;
    const r = await createSession({ portalId: nextPid(), upstream: `${upstream.base}/flaky.m3u8`, headers, live: false });
    const res = await get(r.url);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('#EXTM3U');
  });

  test('gives up after the last retry (5xx too)', async () => {
    streamTiming.firstPlaylistRetryMs = [1, 1];
    const r = await createSession({ portalId: nextPid(), upstream: `${upstream.base}/down.m3u8`, headers, live: false });
    const res = await get(r.url);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'Upstream responded HTTP 503' });
  });

  test('other errors are not retried', async () => {
    streamTiming.firstPlaylistRetryMs = [5000];
    const r = await createSession({ portalId: nextPid(), upstream: `${portal.base}/live/hls/5.m3u8`, headers: { Cookie: 'x' }, live: true });
    const t = Date.now();
    const res = await get(r.url); // the mock answers 403 without the STB user agent
    expect(res.statusCode).toBe(502);
    expect(Date.now() - t).toBeLessThan(2000);
  });
});

describe('HLS proxy', () => {
  test('rewrites playlist URIs through the session and proxies segments/keys', async () => {
    const r = await createSession({ portalId: nextPid(), upstream: `${portal.base}/live/hls/5.m3u8`, headers, live: true });
    const res = await get(r.url);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/vnd.apple.mpegurl');
    expect(res.headers['cache-control']).toBe('no-cache');
    const p = (u: string) => `/stream/${r.sessionId}/r?u=${enc(u)}`;
    expect(res.body).toBe(
      [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:4',
        `#EXT-X-KEY:METHOD=AES-128,URI="${p(`${portal.base}/live/hls/key.bin`)}"`,
        '',
        '#EXTINF:4,',
        p(`${portal.base}/live/hls/seg1.ts`),
        '#EXTINF:4,',
        p(`${portal.base}/abs/seg2.ts`),
        '',
      ].join('\n'),
    );

    const seg = await get(p(`${portal.base}/abs/seg2.ts`));
    expect(seg.statusCode).toBe(200);
    expect(seg.headers['content-type']).toBe('video/mp2t');
    expect(seg.body).toBe('SEGMENT:/abs/seg2.ts');
    const key = await get(p(`${portal.base}/live/hls/key.bin`));
    expect(key.body).toBe('SEGMENT:/live/hls/key.bin');
  });

  test('detects playlists by content-type or .m3u8 path (CRLF input)', async () => {
    const r = await createSession({ portalId: nextPid(), upstream: `${upstream.base}/plain.m3u8`, headers, live: true });
    const res = await get(r.url);
    expect(res.headers['content-type']).toBe('application/vnd.apple.mpegurl');
    expect(res.body).toBe(`#EXTM3U\n#EXTINF:2,\n/stream/${r.sessionId}/r?u=${enc('http://cdn.example/a.ts')}\n`);

    const nested = await get(`/stream/${r.sessionId}/r?u=${enc(`${upstream.base}/nested`)}`);
    expect(nested.headers['content-type']).toBe('application/vnd.apple.mpegurl');
    expect(nested.body).toBe(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n/stream/${r.sessionId}/r?u=${enc(`${upstream.base}/low/index.m3u8`)}`);
  });

  test('forwards Range to upstream and passes 206 through', async () => {
    const r = await createSession({ portalId: nextPid(), upstream: `${upstream.base}/x.m3u8`, headers, live: true });
    const echo = await get(`/stream/${r.sessionId}/r?u=${enc(`${upstream.base}/echo`)}`, { range: 'bytes=0-9' });
    expect(echo.json()).toEqual({ range: 'bytes=0-9', ua: STB_UA });
    const noRange = await get(`/stream/${r.sessionId}/r?u=${enc(`${upstream.base}/echo`)}`);
    expect(noRange.json()).toEqual({ range: null, ua: STB_UA });
    const untyped = await get(`/stream/${r.sessionId}/r?u=${enc(`${upstream.base}/notype`)}`);
    expect(untyped.statusCode).toBe(200);
    expect(untyped.headers['content-type']).toBeUndefined();
    expect(untyped.body).toBe('raw');
    const partial = await get(`/stream/${r.sessionId}/r?u=${enc(`${upstream.base}/partial`)}`);
    expect(partial.statusCode).toBe(206);
    expect(partial.headers['content-range']).toBe('bytes 0-1/2');
    expect(partial.body).toBe('ab');
  });

  test('errors: missing u, unknown file, upstream HTTP error, unreachable upstream', async () => {
    const r = await createSession({ portalId: nextPid(), upstream: `${upstream.base}/missing.m3u8`, headers, live: true });
    const missingU = await get(`/stream/${r.sessionId}/r`);
    expect(missingU.statusCode).toBe(400);
    expect(missingU.json()).toEqual({ error: 'Missing url' });
    const unknown = await get(`/stream/${r.sessionId}/file`);
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ error: 'Not found' });
    const notFound = await get(r.url);
    expect(notFound.statusCode).toBe(502);
    expect(notFound.json()).toEqual({ error: 'Upstream responded HTTP 404' });

    // /r only fetches origins belonging to this stream (not an open proxy).
    const foreign = await get(`/stream/${r.sessionId}/r?u=${enc('http://evil.example/steal')}`);
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json()).toEqual({ error: 'URL is not part of this stream' });
    const garbage = await get(`/stream/${r.sessionId}/r?u=${enc('not a url')}`);
    expect(garbage.statusCode).toBe(403);

    const closed = await closedPortUrl();
    const dead = await createSession({ portalId: nextPid(), upstream: `${closed}/live.m3u8`, headers, live: true });
    const refused = await get(`/stream/${dead.sessionId}/r?u=${enc(`${closed}/seg.ts`)}`);
    expect(refused.statusCode).toBe(502);
    expect(refused.json()).toEqual({ error: 'Upstream error: ECONNREFUSED' });
    const ftp = await createSession({ portalId: nextPid(), upstream: 'ftp://example/live.m3u8', headers, live: true });
    const scheme = await get(ftp.url);
    expect(scheme.statusCode).toBe(502);
    expect(scheme.json()).toEqual({ error: 'Upstream error: fetch failed' });
  });

  test('hosts referenced by a playlist become fetchable for that session only', async () => {
    const r = await createSession({ portalId: nextPid(), upstream: `${upstream.base}/plain.m3u8`, headers, live: true });
    const other = await createSession({ portalId: nextPid(), upstream: `${upstream.base}/x.m3u8`, headers, live: true });
    const cdnUrl = `/stream/${r.sessionId}/r?u=${enc('http://cdn.example/a.ts')}`;
    expect((await get(cdnUrl)).statusCode).toBe(403); // not referenced by any playlist yet
    await get(r.url); // playlist references http://cdn.example/a.ts
    const cdnRes = await get(cdnUrl);
    expect(cdnRes.statusCode).toBe(502); // allowed through the gate (fetch itself fails: no such host)
    expect((await get(`/stream/${other.sessionId}/r?u=${enc('http://cdn.example/a.ts')}`)).statusCode).toBe(403);
  });
});

describe('flaky providers: no answer → tried again', () => {
  test('a request without an answer within answerMs is tried again; after the last try → 502', async () => {
    Object.assign(upstreamLimits, { answerMs: 100, hedgeMs: 5000 });
    const ok = await createSession({ portalId: nextPid(), upstream: `${upstream.base}/hang-once/live.m3u8`, headers, live: true });
    const res = await get(ok.url);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain(`/stream/${ok.sessionId}/r?u=`);
    expect(hits['/hang-once/live.m3u8']).toBe(2);

    const dead = await createSession({ portalId: nextPid(), upstream: `${upstream.base}/hang.m3u8`, headers, live: true });
    const gaveUp = await get(dead.url);
    expect(gaveUp.statusCode).toBe(502);
    expect(gaveUp.json()).toEqual({ error: 'Upstream error: the provider did not answer' });
    expect(hits['/hang.m3u8']).toBe(3);
  });

  test('a redirect target without an answer is tried again on its own (the play link is single-use)', async () => {
    Object.assign(upstreamLimits, { answerMs: 100, hedgeMs: 5000 });
    const r = await createSession({ portalId: nextPid(), upstream: `${upstream.base}/once/slow-once.m3u8`, headers, live: false });
    const res = await get(r.url);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain(enc(`${upstream.base}/tok/seg1.ts`));
    expect(hits['/once/slow-once.m3u8']).toBe(1);
    expect(hits['/tok/slow-once.m3u8']).toBe(2);
  });

  test('without an answer after hedgeMs another try starts alongside; the first answer is used, the others cancelled', async () => {
    Object.assign(upstreamLimits, { answerMs: 5000, hedgeMs: 100 });
    const t0 = Date.now();
    const r = await createSession({ portalId: nextPid(), upstream: `${upstream.base}/hang-once/hedge.m3u8`, headers, live: true });
    expect((await get(r.url)).statusCode).toBe(200);
    expect(Date.now() - t0).toBeLessThan(2000); // not the 5 s answer deadline
    expect(hits['/hang-once/hedge.m3u8']).toBe(2);

    // Both tries answer (the first late): the second is used, the late one dropped.
    const late = await createSession({ portalId: nextPid(), upstream: `${upstream.base}/late-first.m3u8`, headers, live: true });
    const res = await get(late.url);
    expect(res.body).toContain('#EXTM3U');
    await waitFor(() => lateAnswered, 5000, 'late answer');
    expect(hits['/late-first.m3u8']).toBe(2);

    // Every try at once: the last one's error is reported.
    Object.assign(upstreamLimits, { answerMs: 300, hedgeMs: 20 });
    const dead = await createSession({ portalId: nextPid(), upstream: `${upstream.base}/hang.m3u8`, headers, live: true });
    expect((await get(dead.url)).json()).toEqual({ error: 'Upstream error: the provider did not answer' });
    expect(hits['/hang.m3u8']).toBe(3);
  });

  test('a refusal from another try does not beat a slow proper answer; it counts once no other try is left', async () => {
    Object.assign(upstreamLimits, { answerMs: 5000, hedgeMs: 50 });
    const slow = await createSession({ portalId: nextPid(), upstream: `${upstream.base}/slow-ok.m3u8`, headers, live: true });
    const ok = await get(slow.url);
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain('#EXTM3U');
    expect(hits['/slow-ok.m3u8']).toBe(3);

    Object.assign(upstreamLimits, { answerMs: 400 });
    const refused = await createSession({ portalId: nextPid(), upstream: `${upstream.base}/hang-then-403.m3u8`, headers, live: true });
    const res = await get(refused.url);
    expect(res.json()).toEqual({ error: 'Upstream responded HTTP 403' });
    expect(hits['/hang-then-403.m3u8']).toBe(3);
  });

  test('no more tries once the player has gone', async () => {
    Object.assign(upstreamLimits, { answerMs: 300, hedgeMs: 5000 });
    const server = await buildApp({ logger: false });
    const addr = await server.listen({ port: 0, host: '127.0.0.1' });
    try {
      await withoutFfmpeg(async () => {
        const r = await createSession({ portalId: nextPid(), upstream: `${upstream.base}/hang.m3u8`, headers, live: true });
        const ac = new AbortController();
        const pending = fetch(`${addr}${r.url}`, { signal: ac.signal }).catch(() => 'aborted');
        await waitFor(() => hits['/hang.m3u8'] === 1, 5000, 'first try');
        ac.abort();
        expect(await pending).toBe('aborted');
        await new Promise((res) => setTimeout(res, 800));
        expect(hits['/hang.m3u8']).toBe(1);
      });
    } finally {
      await server.close();
    }
  });
});

describe('movies and episodes: the provider is asked once', () => {
  const vod = (link: string) => createSession({ portalId: nextPid(), upstream: `${upstream.base}${link}`, headers, live: false });

  test('a single-use play link: the playlist is kept, segments are fetched once and shared', async () => {
    const r = await vod('/once/vod.m3u8');
    const first = await get(r.url);
    expect(first.statusCode).toBe(200);
    const seg = (n: number) => first.body.split('\n').find((l) => l.endsWith(enc(`${upstream.base}/tok/seg${n}.ts`)))!;
    expect(seg(1)).toBe(`/stream/${r.sessionId}/r?u=${enc(`${upstream.base}/tok/seg1.ts`)}`);
    expect((await get(r.url)).body).toBe(first.body); // kept: the play link isn't asked again (it would refuse)
    expect(hits['/once/vod.m3u8']).toBe(1);

    // Two requests at the same time (e.g. the player asking twice): the play link is followed once.
    const both = await vod('/once/both.m3u8');
    const [x, y] = await Promise.all([get(both.url), get(both.url)]);
    expect([x.statusCode, y.statusCode]).toEqual([200, 200]);
    expect(hits['/once/both.m3u8']).toBe(1);

    const [a, b] = await Promise.all([get(seg(1)), get(seg(1))]); // two at once: one download
    const c = await get(seg(1));
    for (const x of [a, b, c]) {
      expect(x.statusCode).toBe(200);
      expect(x.body).toBe('SEG1');
      expect(x.headers).toMatchObject({ 'content-type': 'video/mp2t', 'content-length': '4' });
    }
    expect(hits['/tok/seg1.ts']).toBe(1);
    // Byte ranges (Safari asks segments that way) come from the cache too.
    const range = async (r: string) => {
      const x = await get(seg(1), { range: r });
      return [x.statusCode, x.body, x.headers['content-range'] ?? null, x.headers['content-length']];
    };
    expect(await range('bytes=0-')).toEqual([206, 'SEG1', 'bytes 0-3/4', '4']);
    expect(await range('bytes=1-2')).toEqual([206, 'EG', 'bytes 1-2/4', '2']);
    expect(await range('bytes=2-99')).toEqual([206, 'G1', 'bytes 2-3/4', '2']);
    expect(await range('bytes=-3')).toEqual([206, 'EG1', 'bytes 1-3/4', '3']);
    expect(await range('bytes=-9')).toEqual([206, 'SEG1', 'bytes 0-3/4', '4']);
    expect(await range('bytes=0-1,3-3')).toEqual([200, 'SEG1', null, '4']); // several ranges: all of it
    expect(await range('bytes=-')).toEqual([200, 'SEG1', null, '4']);
    expect((await range('bytes=9-'))[0]).toBe(416);
    expect(hits['/tok/seg1.ts']).toBe(1);

    const dir = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('lumen-'));
    stopAllSessions();
    await waitFor(() => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('lumen-')).length < dir.length, 5000, 'cache removal');
  });

  test('segments without a type are MPEG-TS; a playlist served as a segment is rewritten; sub-playlists are not cached', async () => {
    const r = await vod('/tok/vod.m3u8');
    await get(r.url);
    const raw = await get(`/stream/${r.sessionId}/r?u=${enc(`${upstream.base}/tok/notype.ts`)}`);
    expect(raw.headers['content-type']).toBe('video/mp2t');
    expect(raw.body).toBe('RAW');
    const variant = await get(`/stream/${r.sessionId}/r?u=${enc(`${upstream.base}/tok/variant`)}`);
    expect(variant.headers['content-type']).toBe('application/vnd.apple.mpegurl');
    expect(variant.body).toBe(`#EXTM3U\n#EXTINF:4,\n/stream/${r.sessionId}/r?u=${enc(`${upstream.base}/tok/seg1.ts`)}\n#EXT-X-ENDLIST\n`);
    const sub = `/stream/${r.sessionId}/r?u=${enc(`${upstream.base}/tok/vod.m3u8`)}`;
    await get(sub);
    await get(sub);
    expect(hits['/tok/vod.m3u8']).toBe(3);
  });

  test('a play link that cannot be reached: 502, and the next request tries it again', async () => {
    upstreamLimits.tries = 1;
    const closed = await closedPortUrl();
    const r = await createSession({ portalId: nextPid(), upstream: `${closed}/vod.m3u8`, headers, live: false });
    for (let i = 0; i < 2; i++) expect((await get(r.url)).json()).toEqual({ error: 'Upstream error: ECONNREFUSED' });
  });

  test('an unfinished playlist is asked again each time (it grows)', async () => {
    const r = await vod('/multi/event.m3u8');
    await get(r.url);
    await get(r.url);
    expect(hits['/multi/event.m3u8']).toBe(2);
  });

  test('a failing segment is not kept: 502 after the tries, and the next request tries again', async () => {
    upstreamLimits.tries = 2;
    const r = await vod('/tok/vod.m3u8');
    const url = `/stream/${r.sessionId}/r?u=${enc(`${upstream.base}/tok/bad.ts`)}`;
    const res = await get(url);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'Upstream responded HTTP 500' });
    expect(hits['/tok/bad.ts']).toBe(2);
    await get(url);
    expect(hits['/tok/bad.ts']).toBe(4);
  });

  test('a segment that stalls mid-way is given up after segmentMs and tried again', async () => {
    Object.assign(upstreamLimits, { tries: 2, segmentMs: 150 });
    const r = await vod('/tok/vod.m3u8');
    const res = await get(`/stream/${r.sessionId}/r?u=${enc(`${upstream.base}/tok/stall.ts`)}`);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'Upstream error: the provider did not send it in time' });
    expect(hits['/tok/stall.ts']).toBe(2);
  });

  test('ending the session stops a segment download', async () => {
    const r = await vod('/tok/vod.m3u8');
    const pending = get(`/stream/${r.sessionId}/r?u=${enc(`${upstream.base}/tok/stall.ts`)}`);
    await waitFor(() => hits['/tok/stall.ts'] === 1, 5000, 'download started');
    stopAllSessions();
    const res = await pending;
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'Upstream error: stream ended' });
    expect(hits['/tok/stall.ts']).toBe(1);
  });

  test('the cache is bounded: the oldest segments go first', async () => {
    upstreamLimits.cacheLimitBytes = 6;
    const r = await vod('/tok/vod.m3u8');
    await get(r.url); // the playlist: segments are checked for repair (and the result kept with them)
    const seg = (n: number) => get(`/stream/${r.sessionId}/r?u=${enc(`${upstream.base}/tok/seg${n}.ts`)}`);
    await seg(1);
    await seg(2); // 8 bytes > 6: seg1 dropped
    await seg(2);
    expect(hits['/tok/seg2.ts']).toBe(1);
    expect((await seg(1)).body).toBe('SEG1');
    expect(hits['/tok/seg1.ts']).toBe(2);
  });

  test('file mode: ranges go where the play link led; an expired link asks the play link again; 5xx is not expiry', async () => {
    const r = await vod('/multi/movie.mp4');
    expect(r.type).toBe('file');
    expect((await get(r.url, { range: 'bytes=0-' })).body).toBe('movie 1');
    expect((await get(r.url, { range: 'bytes=0-' })).body).toBe('movie 1');
    expect(hits['/multi/movie.mp4']).toBe(1);
    expiredUpTo = 1;
    expect((await get(r.url)).body).toBe('movie 2');
    expect(hits['/multi/movie.mp4']).toBe(2);
    tokStatus = 500;
    expect((await get(r.url)).json()).toEqual({ error: 'Upstream responded HTTP 500' });
    expect(hits['/multi/movie.mp4']).toBe(2);
  });
});

describe('segments whose video lags their audio (tsfix.ts)', () => {
  const vod = async (link: string) => {
    const r = await createSession({ portalId: nextPid(), upstream: `${upstream.base}${link}`, headers, live: false });
    expect((await get(r.url)).statusCode).toBe(200); // the playlist (segment order)
    return (name: string, h: Record<string, string> = {}) => get(`/stream/${r.sessionId}/r?u=${enc(`${upstream.base}/lag/${name}`)}`, h);
  };
  const lagHits = () => Object.entries(hits).reduce((n, [k, v]) => n + (/^\/lag\/.*\.ts$/.test(k) ? v : 0), 0);
  const audioOf = (body: Buffer) => pesTimes(body, AUDIO_PID).map((a) => a.pts);
  const audioFor = (j: number) => lagging.audio.filter((t) => t >= lagging.starts[j] && t < lagging.starts[j + 1]);
  afterEach(() => {
    fixLimits.ahead = 40;
  });

  test('each segment is repaired once, from the few provider segments its audio is in; Range is served from the repaired file', async () => {
    const seg = await vod('/lag/index.m3u8');
    const first = await seg('s0.ts');
    expect(first.statusCode).toBe(200);
    const body = first.rawPayload;
    expect(audioOf(lagging.segments[0])).toEqual([]); // as the provider sends it: no audio
    expect(audioOf(body)).toEqual(audioFor(0));
    expect(pesTimes(body, VIDEO_PID).map((v) => v.dts)).toEqual(pesTimes(lagging.segments[0], VIDEO_PID).map((v) => v.dts + LAG));
    expect(first.headers).toMatchObject({ 'content-type': 'video/mp2t', 'content-length': String(body.length) });
    expect([hits['/lag/s5.ts'], hits['/lag/s6.ts'], hits['/lag/s7.ts']]).toEqual([undefined, undefined, undefined]);

    const before = lagHits();
    const part = await seg('s0.ts', { range: 'bytes=188-375' });
    expect(part.statusCode).toBe(206);
    expect(part.headers['content-range']).toBe(`bytes 188-375/${body.length}`);
    expect(part.rawPayload.equals(body.subarray(188, 376))).toBe(true);
    expect(lagHits()).toBe(before);

    // The next one reuses what was fetched (one new segment, one read ahead).
    expect(audioOf((await seg('s1.ts')).rawPayload)).toEqual(audioFor(1));
    expect(lagHits()).toBeLessThanOrEqual(before + 2);
    for (const n of [2, 6, 7]) expect(audioOf((await seg(`s${n}.ts`)).rawPayload)).toEqual(lagging.audio.filter((t) => t >= lagging.starts[n] && t < (lagging.starts[n + 1] ?? Infinity)));
    expect(Object.values(hits).every((n) => n === 1)).toBe(true); // each provider segment fetched once
  });

  test('a playlist whose segments share a file (byte ranges), or a stream without lag: segments as the provider sent them', async () => {
    const shared = await vod('/lag/byterange.m3u8');
    expect((await shared('s0.ts')).rawPayload.equals(lagging.segments[0])).toBe(true);
    const plain = await vod('/lag/plain.m3u8');
    for (let i = 0; i < 2; i++) expect((await plain('p0.ts')).rawPayload.equals(plainTs.segments[0])).toBe(true);
    expect(hits['/lag/p0.ts']).toBe(1);
  });

  test('a segment the repair needs fails: 502, and asking again tries again', async () => {
    upstreamLimits.tries = 1;
    const seg = await vod('/lag/broken.m3u8');
    const res = await seg('s0.ts');
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'Upstream responded HTTP 500' });
    expect((await seg('s0.ts')).statusCode).toBe(502);
    expect(hits['/lag/bad3.ts']).toBe(2);
    expect(hits['/lag/s0.ts']).toBe(1);
  });

  test('a repair reads at most fixLimits.ahead segments past the one asked for', async () => {
    fixLimits.ahead = 1;
    const seg = await vod('/lag/index.m3u8');
    const res = await seg('s0.ts');
    expect(res.statusCode).toBe(200);
    expect(audioOf(res.rawPayload)).toEqual([]); // its audio is further on
    expect(Object.keys(hits).filter((k) => k.endsWith('.ts')).sort()).toEqual(['/lag/s0.ts', '/lag/s1.ts']);
  });
});

describe('file / ts proxy', () => {
  test('file mode supports byte ranges', async () => {
    const r = await createSession({ portalId: nextPid(), upstream: `${portal.base}/movie/m.mp4`, headers, live: false });
    const full = await get(r.url);
    expect(full.statusCode).toBe(200);
    expect(full.headers).toMatchObject({ 'content-type': 'video/mp4', 'content-length': '1000', 'accept-ranges': 'bytes' });
    expect(full.rawPayload.length).toBe(1000);
    const part = await get(r.url, { range: 'bytes=10-19' });
    expect(part.statusCode).toBe(206);
    expect(part.headers).toMatchObject({ 'content-range': 'bytes 10-19/1000', 'content-length': '10' });
    expect(part.rawPayload.length).toBe(10);
    expect((await get(`/stream/${r.sessionId}/live.ts`)).statusCode).toBe(404);
  });

  test('file mode: upstream HTTP errors become 502', async () => {
    const r = await createSession({ portalId: nextPid(), upstream: `${upstream.base}/empty.mp4`, headers, live: false });
    expect((await get(r.url)).json()).toEqual({ error: 'Upstream responded HTTP 404' });
  });

  test('pipe forwards etag/last-modified and handles bodiless responses', async () => {
    await withoutFfmpeg(async () => {
      const r = await createSession({ portalId: nextPid(), upstream: `${upstream.base}/empty`, headers, live: false });
      expect(r.type).toBe('file');
      const res = await get(r.url);
      expect(res.statusCode).toBe(204);
      expect(res.body).toBe('');
      expect(res.headers.etag).toBe('"e1"');
      expect(res.headers['last-modified']).toBe('Wed, 01 Jan 2025 00:00:00 GMT');
    });
  });

  test('ts mode passes raw TS through without forwarding Range', async () => {
    await withoutFfmpeg(async () => {
      const r = await createSession({ portalId: nextPid(), upstream: `${portal.base}/live/ts/9`, headers, live: true });
      const res = await get(r.url, { range: 'bytes=0-1' });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('video/mp2t');
      expect(res.body).toBe('G'.repeat(188 * 4));
      expect((await get(`/stream/${r.sessionId}/file`)).statusCode).toBe(404);

      const echo = await createSession({ portalId: nextPid(), upstream: `${upstream.base}/echo`, headers, live: true });
      expect((await get(echo.url, { range: 'bytes=0-1' })).json()).toEqual({ range: null, ua: STB_UA });
    });
  });
});

describe('client disconnect', () => {
  test('aborting the player request aborts the upstream fetch', async () => {
    const server = await buildApp({ logger: false });
    const addr = await server.listen({ port: 0, host: '127.0.0.1' });
    try {
      await withoutFfmpeg(async () => {
        const r = await createSession({ portalId: nextPid(), upstream: `${upstream.base}/slow`, headers, live: true });
        expect(r.type).toBe('ts');
        const ac = new AbortController();
        const res = await fetch(`${addr}${r.url}`, { signal: ac.signal });
        expect(res.status).toBe(200);
        const reader = res.body!.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toBe('first');
        ac.abort();
        await waitFor(() => slowClosed, 5000, 'upstream close');
      });
    } finally {
      await server.close();
    }
  });
});

describe('remux (ffmpeg → HLS)', () => {
  const argsFile = () => {
    const f = path.join(scratch, `args-${Math.random().toString(36).slice(2)}.json`);
    process.env.FAKE_FFMPEG_ARGS = f;
    return f;
  };
  const readArgs = async (f: string) => {
    await waitFor(() => fs.existsSync(f) && fs.statSync(f).size > 0, 5000, 'ffmpeg args');
    return JSON.parse(fs.readFileSync(f, 'utf8')) as string[];
  };

  test('live: serves the generated playlist and segments, with live HLS flags', async () => {
    const f = argsFile();
    const r = await createSession({ portalId: nextPid(), upstream: `${portal.base}/live/ts/1`, headers, live: true });
    const pl = await get(r.url);
    expect(pl.statusCode).toBe(200);
    expect(pl.headers['content-type']).toBe('application/vnd.apple.mpegurl');
    expect(pl.headers['cache-control']).toBe('no-cache');
    expect(pl.body).toBe('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg00000.ts\n');

    const seg = await get(`/stream/${r.sessionId}/seg00000.ts`);
    expect(seg.statusCode).toBe(200);
    expect(seg.headers['content-type']).toBe('video/mp2t');
    expect(seg.body).toBe('SEGMENT0');
    expect((await get(`/stream/${r.sessionId}/seg00001.ts`)).json()).toEqual({ error: 'Segment not found' });
    const other = await get(`/stream/${r.sessionId}/file`);
    expect(other.statusCode).toBe(404);
    expect(other.json()).toEqual({ error: 'Not found' });

    const args = await readArgs(f);
    const at = (flag: string) => args[args.indexOf(flag) + 1];
    expect(at('-user_agent')).toBe(STB_UA);
    expect(at('-headers')).toBe('X-User-Agent: Model: MAG250; Link: WiFi\r\nCookie: mac=x\r\n');
    expect(at('-i')).toBe(`${portal.base}/live/ts/1`);
    expect(args).not.toContain('-ss');
    expect(at('-reconnect_streamed')).toBe('1');
    expect(at('-reconnect_on_network_error')).toBe('1');
    expect(at('-rw_timeout')).toBe('15000000'); // a connection that never answers fails (and reconnects) after 15 s
    expect(at('-hls_list_size')).toBe('8');
    expect(at('-hls_flags')).toBe('delete_segments+omit_endlist+independent_segments');
    expect(args).not.toContain('-hls_playlist_type');
    const dir = path.dirname(args[args.length - 1]);
    expect(args[args.length - 1]).toBe(path.join(dir, 'index.m3u8'));
    expect(at('-hls_segment_filename')).toBe(path.join(dir, 'seg%05d.ts'));

    // Ending the session kills ffmpeg and removes the temp dir.
    stopAllSessions();
    await waitFor(() => !fs.existsSync(dir), 5000, 'temp dir removal');
    expect((await get(r.url)).statusCode).toBe(410);
  });

  test('vod: seeks server-side and writes an event playlist; default UA', async () => {
    const f = argsFile();
    const r = await createSession({ portalId: nextPid(), upstream: `${portal.base}/movie/x.mkv`, headers: { Cookie: 'c=1' }, live: false, start: 95.5 });
    expect(r).toMatchObject({ type: 'hls', offset: 95, seek: 0 });
    const args = await readArgs(f);
    const at = (flag: string) => args[args.indexOf(flag) + 1];
    expect(at('-ss')).toBe('95');
    expect(args.indexOf('-ss')).toBeLessThan(args.indexOf('-i'));
    expect(args).not.toContain('-reconnect_streamed'); // a file without Content-Length would be fetched again forever
    expect(at('-user_agent')).toBe('Mozilla/5.0');
    expect(at('-headers')).toBe('Cookie: c=1\r\n');
    expect(at('-hls_list_size')).toBe('0');
    expect(at('-hls_playlist_type')).toBe('event');
    expect(at('-hls_flags')).toBe('independent_segments');
  });

  test('ffmpeg failure surfaces the last stderr lines', async () => {
    process.env.FAKE_FFMPEG = 'fail';
    const pid = nextPid();
    const r = await createSession({ portalId: pid, upstream: `${portal.base}/live/ts/1`, headers, live: true });
    const res = await get(r.url);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'Input/output error Server returned 404 Not Found' });
    // Replacing a session whose ffmpeg already exited must not try to kill it again.
    delete process.env.FAKE_FFMPEG;
    const r2 = await createSession({ portalId: pid, upstream: `${portal.base}/movie/a.mp4`, headers, live: false });
    expect((await get(r.url)).statusCode).toBe(409);
    expect(r2.type).toBe('file');
  });

  test('ffmpeg failure without stderr reports the exit code', async () => {
    process.env.FAKE_FFMPEG = 'silent-fail';
    const r = await createSession({ portalId: nextPid(), upstream: `${portal.base}/live/ts/1`, headers, live: true });
    expect((await get(r.url)).json()).toEqual({ error: 'ffmpeg exited with 1' });
  });

  test('ffmpeg exiting cleanly before writing a playlist → "Stream ended"', async () => {
    const script = path.join(scratch, 'exit0.sh');
    fs.writeFileSync(script, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await hasFfmpeg();
    config.ffmpegPath = script;
    const r = await createSession({ portalId: nextPid(), upstream: `${portal.base}/live/ts/1`, headers, live: true });
    const res = await get(r.url);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'Stream ended' });
  });

  test('spawn errors are reported', async () => {
    expect(await hasFfmpeg()).toBe(true);
    config.ffmpegPath = path.join(scratch, 'vanished-ffmpeg');
    const r = await createSession({ portalId: nextPid(), upstream: `${portal.base}/live/ts/1`, headers, live: true });
    expect(r.type).toBe('hls');
    const res = await get(r.url);
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toMatch(/ENOENT/);
  });

  test('times out with 504 when no segment appears', async () => {
    process.env.FAKE_FFMPEG = 'empty';
    const f = argsFile();
    const r = await createSession({ portalId: nextPid(), upstream: `${portal.base}/live/ts/1`, headers, live: true });
    const dir = path.dirname((await readArgs(f)).at(-1)!);
    await waitFor(() => fs.existsSync(path.join(dir, 'index.m3u8')), 5000, 'empty playlist');
    vi.useFakeTimers({ toFake: ['Date'] });
    const pending = get(r.url);
    await new Promise((res) => setTimeout(res, 600));
    vi.setSystemTime(Date.now() + 30_000);
    const res = await pending;
    expect(res.statusCode).toBe(504);
    expect(res.json()).toEqual({ error: 'Timed out waiting for the stream to start' });
  });

  test('temp dir removal failures are ignored', async () => {
    const f = argsFile();
    const rm = vi.spyOn(fsp, 'rm').mockRejectedValueOnce(new Error('EBUSY'));
    const r = await createSession({ portalId: nextPid(), upstream: `${portal.base}/live/ts/1`, headers, live: true });
    expect((await get(r.url)).statusCode).toBe(200);
    const dir = path.dirname((await readArgs(f)).at(-1)!);
    stopAllSessions();
    await waitFor(() => rm.mock.results.length > 0, 2000, 'rm call');
    await expect(rm.mock.results[0].value).rejects.toThrow('EBUSY');
    expect(fs.existsSync(dir)).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('cleanupTick', () => {
  test('expires sessions by mode-specific idle limits', async () => {
    const now = Date.now();
    const liveRemux = await createSession({ portalId: nextPid(), upstream: `${portal.base}/live/ts/1`, headers, live: true });
    const vodRemux = await createSession({ portalId: nextPid(), upstream: `${portal.base}/movie/x.mkv`, headers, live: false });
    const hls = await createSession({ portalId: nextPid(), upstream: `${portal.base}/live/hls/1.m3u8`, headers, live: true });
    const alive = async (sid: string) => (await get(`/stream/${sid}/nonexistent`)).statusCode !== 410;

    cleanupTick();
    expect(await alive(liveRemux.sessionId)).toBe(true);

    cleanupTick(now + 61_000);
    expect(await alive(liveRemux.sessionId)).toBe(false);
    expect(await alive(vodRemux.sessionId)).toBe(true);

    // Each probe refreshed lastAccess, so measure from a fresh "now".
    const t = Date.now();
    cleanupTick(t + 14 * 60_000);
    expect(await alive(vodRemux.sessionId)).toBe(true);
    cleanupTick(Date.now() + 15 * 60_000 + 1000);
    expect(await alive(vodRemux.sessionId)).toBe(false);
    expect(await alive(hls.sessionId)).toBe(true);

    cleanupTick(Date.now() + 6 * 3600_000 + 1000);
    expect(await alive(hls.sessionId)).toBe(false);
  });
});

describe('audio tracks (remux)', () => {
  const runsFile = () => {
    const f = path.join(scratch, `runs-${Math.random().toString(36).slice(2)}.log`);
    process.env.FAKE_FFMPEG_RUNS = f;
    return f;
  };
  const runs = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]) : []);
  const audioMap = (args: string[]) => args[args.lastIndexOf('-map') + 1];
  const movie = `${portal.base}/movie/x.mkv`;

  test('without a preference the first audio plays and the tracks are listed', async () => {
    const f = runsFile();
    process.env.FAKE_FFMPEG_AUDIO = 'fre,eng';
    const r = await createSession({ portalId: nextPid(), upstream: movie, headers, live: false });
    expect((await get(r.url)).statusCode).toBe(200);
    const t = await sessionTracks(r.sessionId);
    expect(t).toEqual({
      native: false,
      selected: 0,
      audio: [
        { index: 0, language: 'fre', title: null, codec: 'ac3', channels: '5.1(side)' },
        { index: 1, language: 'eng', title: null, codec: 'ac3', channels: '5.1(side)' },
      ],
    });
    expect(runs(f).map(audioMap)).toEqual(['0:a:0?']);
    expect(runs(f)[0]).toEqual(expect.arrayContaining(['-loglevel', 'info', '-nostats']));
  });

  test('the preferred language restarts ffmpeg once on that track before the playlist is served', async () => {
    const f = runsFile();
    process.env.FAKE_FFMPEG_AUDIO = 'fre,eng';
    const r = await createSession({ portalId: nextPid(), upstream: movie, headers, live: false, language: 'eng' });
    const pl = await get(r.url);
    expect(pl.statusCode).toBe(200);
    expect((await get(`/stream/${r.sessionId}/seg00000.ts`)).body).toBe('SEGMENT0');
    expect(runs(f).map(audioMap)).toEqual(['0:a:0?', '0:a:1?']);
    expect((await sessionTracks(r.sessionId)).selected).toBe(1);
    // The first run's folder is gone; only the restarted one remains.
    const dirs = runs(f).map((a) => path.dirname(a[a.length - 1]));
    await waitFor(() => !fs.existsSync(dirs[0]), 5000, 'old dir removed');
    expect(fs.existsSync(dirs[1])).toBe(true);
  });

  test('no restart when the preferred language is first or missing; an explicit choice wins', async () => {
    for (const [audio, language, choice, want] of [
      ['eng,fre', 'eng', undefined, ['0:a:0?']],
      ['fre,-', 'eng', undefined, ['0:a:0?']],
      ['fre,eng', 'eng', 0, ['0:a:0?']],
      ['fre,eng', undefined, 1, ['0:a:1?']],
    ] as const) {
      const f = runsFile();
      process.env.FAKE_FFMPEG_AUDIO = audio;
      const r = await createSession({ portalId: nextPid(), upstream: movie, headers, live: false, language, audio: choice });
      expect((await get(r.url)).statusCode).toBe(200);
      expect(runs(f).map(audioMap)).toEqual(want);
      expect((await sessionTracks(r.sessionId)).selected).toBe(choice ?? 0);
    }
  });

  test('tracks: other modes are native; no listing or no audio → empty; unknown session → 410', async () => {
    const hls = await createSession({ portalId: nextPid(), upstream: `${portal.base}/x/index.m3u8`, headers, live: false });
    expect(await sessionTracks(hls.sessionId)).toEqual({ native: true, audio: [], selected: null });

    process.env.FAKE_FFMPEG_AUDIO = 'none';
    const quiet = await createSession({ portalId: nextPid(), upstream: movie, headers, live: true, language: 'eng' });
    expect(await sessionTracks(quiet.sessionId, 300)).toEqual({ native: false, audio: [], selected: null });

    process.env.FAKE_FFMPEG = 'fail';
    const dead = await createSession({ portalId: nextPid(), upstream: movie, headers, live: false, language: 'eng' });
    expect((await get(dead.url)).statusCode).toBe(502); // ended before listing: not left waiting
    expect((await sessionTracks(dead.sessionId)).audio).toEqual([]);

    const res = await app.inject('/api/streams/nope/tracks');
    expect(res.statusCode).toBe(410);
  });

  test('a playlist request waits at most 25 s for the listing', async () => {
    process.env.FAKE_FFMPEG_AUDIO = 'none';
    const r = await createSession({ portalId: nextPid(), upstream: movie, headers, live: false, language: 'eng' });
    streamTiming.listingWaitMs = 300;
    try {
      expect((await get(r.url)).statusCode).toBe(200);
    } finally {
      streamTiming.listingWaitMs = 25_000;
    }
  });

  test('a killed first run (replaced) leaves the session running', async () => {
    process.env.FAKE_FFMPEG_AUDIO = 'fre,eng';
    const r = await createSession({ portalId: nextPid(), upstream: movie, headers, live: false, language: 'eng' });
    expect((await get(r.url)).statusCode).toBe(200);
    await new Promise((res) => setTimeout(res, 200)); // the killed process's exit has been handled
    expect((await get(r.url)).statusCode).toBe(200);
  });
});

test('a failed remux reports the error without the provider link (it carries the access token)', async () => {
  process.env.FAKE_FFMPEG_FAIL_ONCE = path.join(scratch, `once-${Date.now()}`);
  try {
    const r = await createSession({ portalId: nextPid(), upstream: `${portal.base}/movie/x.mkv`, headers, live: false });
    const res = await get(r.url);
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toBe("The provider didn't open the stream (Operation timed out).");
    expect(res.body).not.toContain('SECRET');
  } finally {
    delete process.env.FAKE_FFMPEG_FAIL_ONCE;
  }
});
