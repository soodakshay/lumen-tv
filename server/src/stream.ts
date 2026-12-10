/**
 * Stream sessions. The browser never talks to the provider directly: portal links need STB headers,
 * are often plain http, and raw MPEG-TS can't play on iPhone. Each play request becomes a session:
 *
 *  - hls:   upstream is HLS → proxy playlists (URIs rewritten back through us) and segments.
 *  - file:  upstream is mp4 → byte-range proxy.
 *  - remux: anything else (TS, mkv…) → ffmpeg copies video, converts audio to AAC, writes HLS to a temp dir.
 *  - ts:    no ffmpeg available → raw TS passthrough (desktop browsers only, via mpegts.js).
 *
 * Most portals allow one stream per MAC, so starting a session ends the portal's previous ones.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { touchClient } from './clients.ts';
import { config } from './config.ts';
import { ffmpegError } from './downloads.ts';
import { fetchFollow, HttpError, sleep } from './http.ts';
import { parseAudioTracks, preferredTrack, type AudioTrack } from './tracks.ts';

type Mode = 'hls' | 'file' | 'remux' | 'ts';

interface Session {
  id: string;
  portalId: number;
  upstream: string;
  headers: Record<string, string>;
  mode: Mode;
  live: boolean;
  start: number;
  lastAccess: number;
  dir?: string;
  proc?: ChildProcess;
  ended: boolean;
  error: string | null;
  /** Origins this session may fetch via /r (the upstream plus hosts referenced by its playlists). */
  origins: Set<string>;
  /**
   * remux: the audio stream to convert (default: the first). With a preferred language and no explicit choice,
   * ffmpeg restarts once on that language's stream as soon as it has listed the input (before any playlist is served:
   * ffmpeg can't map "this language, else the first" itself).
   */
  audio?: number;
  language?: string;
  /** remux: the input's audio streams, once ffmpeg has printed them. */
  tracks: AudioTrack[] | null;
}

export interface PlayResult {
  sessionId: string;
  url: string;
  type: 'hls' | 'file' | 'ts';
  /** Seconds already skipped server-side (remux with start) — add to player currentTime. */
  offset: number;
  /** Seconds the player should seek to after loading. */
  seek: number;
}

const sessions = new Map<string, Session>();

let ffmpegAvailable: Promise<boolean> | null = null;

/** Test hook: forget the cached ffmpeg probe. */
export function resetFfmpegCheck() {
  ffmpegAvailable = null;
}
export function hasFfmpeg(): Promise<boolean> {
  ffmpegAvailable ??= new Promise((resolve) => {
    const p = spawn(config.ffmpegPath, ['-version'], { stdio: 'ignore' });
    p.on('error', () => resolve(false));
    p.on('exit', (code) => resolve(code === 0));
  });
  return ffmpegAvailable;
}

function detectMode(url: string, live: boolean, ffmpeg: boolean): Mode {
  const u = new URL(url);
  const p = u.pathname.toLowerCase();
  const ext = (u.searchParams.get('extension') ?? '').toLowerCase();
  if (/\.m3u8?$/.test(p) || ext === 'm3u8') return 'hls';
  if (!live && /\.(mp4|m4v|mov)$/.test(p)) return 'file';
  if (ffmpeg) return 'remux';
  return live ? 'ts' : 'file';
}

export async function createSession(opts: {
  portalId: number;
  upstream: string;
  headers: Record<string, string>;
  live: boolean;
  start?: number;
  /** Audio stream to play (index among the input's audio streams); remux only. */
  audio?: number;
  /** Preferred audio language (a LANGUAGES key); remux puts that stream first. */
  language?: string;
}): Promise<PlayResult> {
  for (const s of sessions.values()) if (s.portalId === opts.portalId) endSession(s);

  const mode = detectMode(opts.upstream, opts.live, await hasFfmpeg());
  const start = Math.max(0, Math.floor(opts.start ?? 0));
  const s: Session = {
    id: crypto.randomBytes(12).toString('base64url'),
    portalId: opts.portalId,
    upstream: opts.upstream,
    headers: opts.headers,
    mode,
    live: opts.live,
    start,
    lastAccess: Date.now(),
    ended: false,
    error: null,
    origins: new Set([new URL(opts.upstream).origin]),
    audio: opts.audio,
    language: opts.language,
    tracks: null,
  };
  sessions.set(s.id, s);
  if (mode === 'remux') startFfmpeg(s);

  const base = `/stream/${s.id}`;
  switch (mode) {
    case 'hls':
      return { sessionId: s.id, url: `${base}/index.m3u8`, type: 'hls', offset: 0, seek: start };
    case 'remux':
      return { sessionId: s.id, url: `${base}/index.m3u8`, type: 'hls', offset: start, seek: 0 };
    case 'file':
      return { sessionId: s.id, url: `${base}/file`, type: 'file', offset: 0, seek: start };
    case 'ts':
      return { sessionId: s.id, url: `${base}/live.ts`, type: 'ts', offset: 0, seek: 0 };
  }
}

function startFfmpeg(s: Session) {
  s.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumen-'));
  const { 'User-Agent': ua, ...rest } = s.headers;
  const headerBlob = Object.entries(rest)
    .map(([k, v]) => `${k}: ${v}\r\n`)
    .join('');
  const args = [
    '-hide_banner',
    '-loglevel', 'info', // the input's stream listing gives the audio tracks
    '-nostats',
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_delay_max', '5',
    '-user_agent', ua ?? 'Mozilla/5.0',
    '-headers', headerBlob,
    '-fflags', '+genpts+discardcorrupt',
    ...(s.start ? ['-ss', String(s.start)] : []),
    '-i', s.upstream,
    '-map', '0:v:0?',
    '-map', `0:a:${s.audio ?? 0}?`,
    '-c:v', 'copy',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ac', '2',
    '-f', 'hls',
    '-hls_time', '4',
    ...(s.live
      ? ['-hls_list_size', '8', '-hls_flags', 'delete_segments+omit_endlist+independent_segments']
      : ['-hls_list_size', '0', '-hls_playlist_type', 'event', '-hls_flags', 'independent_segments']),
    '-hls_segment_filename', path.join(s.dir, 'seg%05d.ts'),
    path.join(s.dir, 'index.m3u8'),
  ];
  const proc = spawn(config.ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  s.proc = proc;
  const restartOnPreferred = () => {
    const idx = s.language && s.audio === undefined ? preferredTrack(s.tracks!, s.language) : null;
    s.audio ??= idx ?? 0;
    if (!idx) return;
    proc.kill('SIGKILL');
    removeDir(s.dir!);
    startFfmpeg(s);
  };
  let stderr = '';
  let head = ''; // the start of stderr, until the input listing is complete
  proc.stderr!.on('data', (d) => {
    const text = d.toString();
    stderr = (stderr + text).slice(-2000);
    if (!s.tracks && head.length < 200_000) {
      head += text;
      s.tracks = parseAudioTracks(head);
      if (s.tracks) restartOnPreferred();
    }
  });
  proc.on('error', (err) => {
    s.error = err.message;
    s.ended = true;
  });
  proc.on('exit', (code) => {
    if (s.proc !== proc) return; // replaced (preferred audio)
    s.ended = true;
    // Sent to the player (stream URLs need no login): never with the provider link, which carries the access token.
    if (code && !s.error) s.error = ffmpegError(stderr.trim().split('\n').slice(-2).join(' ')) || `ffmpeg exited with ${code}`;
  });
}

const removeDir = (dir: string) => fsp.rm(dir, { recursive: true, force: true }).catch(() => {});

function endSession(s: Session) {
  sessions.delete(s.id);
  s.ended = true;
  if (s.proc && s.proc.exitCode === null) s.proc.kill('SIGKILL');
  if (s.dir) removeDir(s.dir);
}

export function stopAllSessions() {
  for (const s of sessions.values()) endSession(s);
}

/** ffmpeg sessions stop when the player stops requesting; plain proxy sessions are cheap and live longer. */
export function cleanupTick(now = Date.now()) {
  for (const s of sessions.values()) {
    const idle = now - s.lastAccess;
    const limit = s.mode === 'remux' ? (s.live ? 60_000 : 15 * 60_000) : 6 * 3600_000;
    if (idle > limit) endSession(s);
  }
}

setInterval(cleanupTick, 15_000).unref();

/**
 * Where live captions can read this session's audio without a second provider stream: the local remux
 * playlist, or the provider's VOD URL (same link and headers the player uses). Null for live TV.
 */
export function captionInput(id: string): { input: string; headers: Record<string, string> } | null {
  const s = sessions.get(id);
  if (!s || s.live) return null; // live sessions include every 'ts' one
  if (s.mode === 'remux') return { input: path.join(s.dir!, 'index.m3u8'), headers: {} };
  return { input: s.upstream, headers: s.headers };
}

/**
 * The audio tracks of a play session. Only server-converted (remux) streams list them; the player reads
 * the others' tracks itself (`native: true`). `selected` is the track playing (null when unknown).
 */
export async function sessionTracks(id: string, timeoutMs = 20_000): Promise<{ native: boolean; audio: AudioTrack[]; selected: number | null }> {
  const s = getSession(id);
  if (s.mode !== 'remux') return { native: true, audio: [], selected: null };
  const t0 = Date.now();
  while (!s.tracks && !s.ended && Date.now() - t0 < timeoutMs) await sleep(100);
  const audio = s.tracks ?? [];
  const selected = audio.length ? s.audio! : null;
  return { native: false, audio, selected };
}

function getSession(id: string): Session {
  const s = sessions.get(id);
  if (!s) throw new HttpError(410, 'Stream session expired');
  s.lastAccess = Date.now();
  touchClient(s.portalId);
  return s;
}

function originOf(u: string): string {
  try {
    return new URL(u).origin;
  } catch {
    return '';
  }
}

const encodeUrl = (u: string) => Buffer.from(u).toString('base64url');
const decodeUrl = (u: string) => Buffer.from(u, 'base64url').toString();

function rewritePlaylist(text: string, base: string, s: Session): string {
  const proxied = (u: string) => {
    const abs = new URL(u, base);
    s.origins.add(abs.origin);
    return `/stream/${s.id}/r?u=${encodeUrl(abs.href)}`;
  };
  return text
    .split(/\r?\n/)
    .map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith('#')) return t.replace(/URI="([^"]+)"/g, (_, u) => `URI="${proxied(u)}"`);
      return proxied(t);
    })
    .join('\n');
}

async function upstreamFetch(s: Session, url: string, req: FastifyRequest, range = false): Promise<Response> {
  const ac = new AbortController();
  req.raw.on('close', () => ac.abort());
  const headers = { ...s.headers };
  if (range && req.headers.range) headers.Range = String(req.headers.range);
  try {
    return (await fetchFollow(url, { headers, signal: ac.signal })).res;
  } catch (err: any) {
    throw new HttpError(502, `Upstream error: ${err?.cause?.code || err?.message}`);
  }
}

/**
 * Retry delays for a stream's first playlist. Right after create_link, some providers answer 404
 * (or 5xx) for a few seconds, typically while the previous stream on the same MAC is still
 * counted as active. Safari would report that as "format not supported". Tests set [].
 */
/** listingWaitMs: how long a remux playlist request waits for ffmpeg's input listing (preferred audio). */
export const streamTiming = { firstPlaylistRetryMs: [1000, 2000, 3000], listingWaitMs: 25_000 };

async function sendPlaylistOrBody(s: Session, url: string, req: FastifyRequest, reply: FastifyReply) {
  let res = await upstreamFetch(s, url, req, true);
  if (url === s.upstream) {
    for (const ms of streamTiming.firstPlaylistRetryMs) {
      if (res.status !== 404 && res.status < 500) break;
      await res.body?.cancel();
      await sleep(ms);
      res = await upstreamFetch(s, url, req, true);
    }
  }
  if (!res.ok && res.status !== 206) throw new HttpError(502, `Upstream responded HTTP ${res.status}`);
  const type = res.headers.get('content-type') ?? '';
  const isPlaylist = /mpegurl/i.test(type) || /\.m3u8?($|\?)/i.test(new URL(res.url).pathname);
  if (isPlaylist) {
    const text = await res.text();
    return reply
      .header('content-type', 'application/vnd.apple.mpegurl')
      .header('cache-control', 'no-cache')
      .send(rewritePlaylist(text, res.url, s));
  }
  return pipe(res, reply);
}

function pipe(res: Response, reply: FastifyReply) {
  reply.code(res.status);
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
    const v = res.headers.get(h);
    if (v) reply.header(h, v);
  }
  if (!res.body) return reply.send();
  return reply.send(Readable.fromWeb(res.body as any));
}

async function waitForFile(s: Session, file: string, check: (text: string) => boolean, timeoutMs: number): Promise<string> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const text = await fsp.readFile(file, 'utf8');
      if (check(text)) return text;
    } catch {
      /* not written yet */
    }
    if (s.ended) throw new HttpError(502, s.error || 'Stream ended');
    await sleep(250);
  }
  throw new HttpError(504, 'Timed out waiting for the stream to start');
}

export async function handleStream(req: FastifyRequest, reply: FastifyReply) {
  const { sid, file } = req.params as { sid: string; file: string };
  const s = getSession(sid);

  if (s.mode === 'remux') {
    if (file === 'index.m3u8') {
      // Until ffmpeg has listed the input it may still restart on the preferred audio (in a new folder).
      const t0 = Date.now();
      while (s.language && !s.tracks && !s.ended && Date.now() - t0 < streamTiming.listingWaitMs) await sleep(100);
      const text = await waitForFile(s, path.join(s.dir!, 'index.m3u8'), (t) => t.includes('#EXTINF'), 25_000);
      return reply.header('content-type', 'application/vnd.apple.mpegurl').header('cache-control', 'no-cache').send(text);
    }
    if (/^seg\d+\.ts$/.test(file)) {
      const p = path.join(s.dir!, file);
      if (!fs.existsSync(p)) throw new HttpError(404, 'Segment not found');
      return reply.header('content-type', 'video/mp2t').send(fs.createReadStream(p));
    }
    throw new HttpError(404, 'Not found');
  }

  if (s.mode === 'hls') {
    if (file === 'index.m3u8') return sendPlaylistOrBody(s, s.upstream, req, reply);
    if (file === 'r') {
      const u = (req.query as { u?: string }).u;
      if (!u) throw new HttpError(400, 'Missing url');
      // Only hosts this stream actually uses — /r must not become an open proxy.
      const target = decodeUrl(u);
      if (!s.origins.has(originOf(target))) throw new HttpError(403, 'URL is not part of this stream');
      return sendPlaylistOrBody(s, target, req, reply);
    }
  }

  if ((s.mode === 'file' && file === 'file') || (s.mode === 'ts' && file === 'live.ts')) {
    const res = await upstreamFetch(s, s.upstream, req, s.mode === 'file');
    if (!res.ok && res.status !== 206) throw new HttpError(502, `Upstream responded HTTP ${res.status}`);
    return pipe(res, reply);
  }

  throw new HttpError(404, 'Not found');
}
