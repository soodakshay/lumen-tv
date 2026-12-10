import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { config } from '../src/config.ts';
import { STB_UA } from '../src/stalker.ts';
import { cleanupTick, createSession, hasFfmpeg, resetFfmpegCheck, sessionTracks, stopAllSessions, streamTiming } from '../src/stream.ts';
import { closedPortUrl, startUpstream, tmpDir, waitFor } from './helpers/feat-util.ts';
import { startMockPortal } from './helpers/mockPortal.ts';

const realFfmpeg = config.ffmpegPath;
const portal = await startMockPortal();
const app = await buildApp({ logger: false });
const scratch = tmpDir();
const headers = { 'User-Agent': STB_UA, 'X-User-Agent': 'Model: MAG250; Link: WiFi', Cookie: 'mac=x' };

let slowClosed = false;
/** /flaky.m3u8 answers 404 this many more times, then serves a playlist. */
let flakyLeft = 0;
/** Upstream for edge cases: echoes request headers and serves odd responses. */
const upstream = await startUpstream((req, res) => {
  const u = new URL(req.url!, 'http://x');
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
    const gone = await get(first.url);
    expect(gone.statusCode).toBe(410);
    expect(gone.json()).toEqual({ error: 'Stream session expired' });
    expect((await get(second.url)).statusCode).toBe(200);
    expect((await get(other.url)).statusCode).toBe(200);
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
    expect((await get(r.url)).statusCode).toBe(410);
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
