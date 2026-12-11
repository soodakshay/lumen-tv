/**
 * Stream sessions. The browser never talks to the provider directly: portal links need STB headers,
 * are often plain http, and raw MPEG-TS can't play on iPhone. Each play request becomes a session:
 *
 *  - hls:   upstream is HLS → proxy playlists (URIs rewritten back through us) and segments. For movies and
 *           episodes each segment is fetched from the provider once and kept for the session (cache), and
 *           segments whose video timestamps lag their audio are repaired (tsfix.ts).
 *  - file:  upstream is mp4 → byte-range proxy.
 *  - remux: anything else (TS, mkv…) → ffmpeg copies video, converts audio to AAC, writes HLS to a temp dir.
 *  - ts:    no ffmpeg available → raw TS passthrough (desktop browsers only, via mpegts.js).
 *
 * Most portals allow one stream per MAC, so starting a session ends the portal's previous ones.
 * Providers can be flaky (some leave about one connection in ten unanswered): every provider request gets a
 * short deadline for its answer and is tried again (upstreamLimits).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { touchClient } from './clients.ts';
import { config } from './config.ts';
import { ffmpegError } from './downloads.ts';
import { fetchFollow, HttpError, sleep } from './http.ts';
import { parseAudioTracks, preferredTrack, type AudioTrack } from './tracks.ts';
import { fixLimits, fixSegment } from './tsfix.ts';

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
  /**
   * Movies/episodes: where the provider's play link led. Later requests go there: play links are often
   * single-use, and asking one again can count as a second stream.
   */
  resolved?: string;
  /** Movies/episodes: set while a request follows the play link (others wait for it rather than ask it again). */
  resolving?: Promise<unknown>;
  /** hls movies/episodes: the main playlist, rewritten (it doesn't change). */
  playlist?: string;
  /**
   * hls movies/episodes: segments fetched once (files in `dir`), by URL, and as the player gets them (repaired
   * or not) by `fixed <URL>`.
   */
  cache: Map<string, Promise<Cached>>;
  /** Finished cache entries, oldest first, and their total size. */
  cached: { key: string; c: Cached }[];
  cacheBytes: number;
  /** Aborted when the session ends (stops cache downloads). */
  ac: AbortController;
  /** hls movies/episodes: each segment's successor in its finished playlist (null: the last). */
  next: Map<string, string | null>;
  /** The video lag repaired in this stream (tsfix.ts), once a segment needed it. */
  skew?: number;
  /** Segments found to need no repair (served as the provider sent them). */
  asIs: Set<string>;
}

interface Cached {
  file: string;
  type: string;
  size: number;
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
/**
 * Sessions ended because a newer one started on the same portal (most providers allow one stream at a time),
 * newest last. Their requests answer 409, not 410: the player then says so instead of asking for the stream
 * again, which would end the newer one in turn (two devices taking the stream from each other).
 */
const replaced = new Set<string>();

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
  for (const s of sessions.values()) {
    if (s.portalId !== opts.portalId) continue;
    endSession(s);
    replaced.add(s.id);
    if (replaced.size > 100) replaced.delete(replaced.values().next().value!);
  }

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
    cache: new Map(),
    cached: [],
    cacheBytes: 0,
    ac: new AbortController(),
    next: new Map(),
    asIs: new Set(),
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
    // Live only: on a file without Content-Length, ffmpeg would fetch it again at every end, forever.
    ...(s.live ? ['-reconnect_streamed', '1'] : []),
    '-reconnect_on_network_error', '1',
    '-reconnect_delay_max', '5',
    // A provider connection that never answers fails after 15 s (and reconnects) instead of hanging for minutes.
    '-rw_timeout', '15000000',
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
  s.ac.abort();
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
 * Where live captions read a movie's or episode's audio: the remux output, or this server's own stream URL,
 * i.e. the player's provider session and segment cache (and its repaired segments, see tsfix.ts). Never the
 * provider link itself: asking it again starts a second stream on the same MAC (most providers allow one),
 * which made playback stutter, and play links are often single-use. Null for live TV.
 */
export function captionInput(id: string): string | null {
  const s = getSession(id);
  if (s.live) return null;
  if (s.mode === 'remux') return path.join(s.dir!, 'index.m3u8');
  const host = ['0.0.0.0', '::', ''].includes(config.host) ? '127.0.0.1' : config.host;
  return `http://${host.includes(':') ? `[${host}]` : host}:${config.port}/stream/${s.id}/${s.mode === 'hls' ? 'index.m3u8' : 'file'}`;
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

/** The session, or 409 (replaced by a newer stream on its portal) or 410 (unknown: ended, or the server restarted). */
export function getSession(id: string): Session {
  const s = sessions.get(id);
  if (!s && replaced.has(id)) throw new HttpError(409, 'Another stream started on this portal (the provider allows one at a time).');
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
  const segments: string[] = [];
  const proxied = (u: string) => {
    const abs = new URL(u, base);
    s.origins.add(abs.origin);
    return `/stream/${s.id}/r?u=${encodeUrl(abs.href)}`;
  };
  const out = text
    .split(/\r?\n/)
    .map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith('#')) return t.replace(/URI="([^"]+)"/g, (_, u) => `URI="${proxied(u)}"`);
      segments.push(new URL(t, base).href);
      return proxied(t);
    })
    .join('\n');
  // A finished media playlist (each segment its own file): repairing a segment reads the ones after it.
  if (!s.live && text.includes('#EXT-X-ENDLIST') && new Set(segments).size === segments.length) {
    segments.forEach((u, i) => s.next.set(u, segments[i + 1] ?? null));
  }
  return out;
}

/**
 * Provider requests: without an answer (response headers) after hedgeMs another try starts alongside (the first
 * to answer wins); each try gives up after answerMs; `tries` in all. A cached segment download may take
 * segmentMs per try. cacheLimitBytes bounds a session's segment cache (oldest dropped first). Tests shrink them.
 */
export const upstreamLimits = { hedgeMs: 2000, answerMs: 10_000, tries: 3, segmentMs: 60_000, cacheLimitBytes: 1.5e9 };

/**
 * GET from the provider with the session's headers, under upstreamLimits. Resolves with where redirects led.
 * Each redirect hop is tried again on its own: asking the play link again would fail when it is single-use.
 */
function upstreamFetch(
  s: Session,
  url: string,
  opts: { range?: string; signal: AbortSignal },
): Promise<{ res: Response; url: string }> {
  const headers = { ...s.headers };
  if (opts.range) headers.Range = opts.range;
  return fetchFollow(url, { headers }, 5, (u) => answer(u, headers, opts));
}

/**
 * One request (no redirects). Some providers leave a share of connections unanswered: rather than wait for those,
 * another try starts after hedgeMs (or at once when one fails), and the first answer is used. An error answer
 * (e.g. a provider refusing a second connection) only counts when no other try is still running.
 */
function answer(url: string, headers: Record<string, string>, opts: { signal: AbortSignal }): Promise<Response> {
  const { tries } = upstreamLimits;
  return new Promise((resolve, reject) => {
    const running = new Set<AbortController>();
    let started = 0;
    let failed = 0;
    let settled = false;
    let hedge: ReturnType<typeof setTimeout> | undefined;
    let fallback: { res: Response; ac: AbortController } | null = null;
    const cancel = () => {
      for (const ac of running) ac.abort(new Error('cancelled'));
    };
    opts.signal.addEventListener('abort', cancel, { once: true });
    const launch = () => {
      if (started === tries) return; // (settling clears the hedge timer, so no try starts after it)
      started++;
      const ac = new AbortController();
      running.add(ac);
      const timer = setTimeout(() => ac.abort(new Error('the provider did not answer')), upstreamLimits.answerMs);
      clearTimeout(hedge);
      hedge = setTimeout(launch, upstreamLimits.hedgeMs);
      const settle = (res: Response | null, err?: any) => {
        clearTimeout(timer);
        running.delete(ac);
        if (settled) return; // an answer came first (this try is aborted, a late response with it)
        if (res && res.status >= 400 && running.size) {
          fallback?.ac.abort();
          fallback = { res, ac };
          return;
        }
        const answered = res ?? (running.size ? null : fallback?.res);
        if (answered) {
          settled = true;
          clearTimeout(hedge);
          for (const other of running) other.abort(new Error('another try answered'));
          if (answered !== fallback?.res) fallback?.ac.abort();
          return resolve(answered);
        }
        failed++;
        if (failed === tries || opts.signal.aborted) {
          settled = true;
          clearTimeout(hedge);
          reject(new HttpError(502, `Upstream error: ${err.cause?.code || err.message}`));
        } else if (!running.size) launch(); // failed fast (e.g. refused): no need to wait for the next try
      };
      fetch(url, { headers, signal: ac.signal, redirect: 'manual' }).then(settle, (err) => settle(null, err));
    };
    launch();
  });
}

/** Aborted when the browser's request closes (it also closes once the answer is sent: harmless then). */
function clientSignal(req: FastifyRequest): AbortSignal {
  const ac = new AbortController();
  req.raw.on('close', () => ac.abort());
  return ac.signal;
}

/**
 * Retry delays for a stream's first playlist. Right after create_link, some providers answer 404
 * (or 5xx) for a few seconds, typically while the previous stream on the same MAC is still
 * counted as active. Safari would report that as "format not supported". Tests set [].
 */
/** listingWaitMs: how long a remux playlist request waits for ffmpeg's input listing (preferred audio). */
export const streamTiming = { firstPlaylistRetryMs: [1000, 2000, 3000], listingWaitMs: 25_000 };

/**
 * The session's own link: for movies/episodes, where the play link led once it worked (see Session.resolved);
 * if that stops working (token expired) the play link is asked again.
 */
async function fetchMain(s: Session, req: FastifyRequest, range: boolean): Promise<{ res: Response; url: string }> {
  const opts = { range: range ? (req.headers.range as string | undefined) : undefined, signal: clientSignal(req) };
  // Another request is following the play link (e.g. the player asking twice at the start): use where it leads.
  while (s.resolving) await s.resolving;
  const at = s.resolved;
  if (at) {
    const r = await upstreamFetch(s, at, opts);
    const expired = r.res.status >= 400 && r.res.status < 500;
    if (!expired) return r;
    await r.res.body?.cancel();
    s.resolved = undefined;
    return fetchMain(s, req, range);
  }
  // No await between the check above and this: one request follows the link, the others wait.
  const r = followLink(s, opts);
  if (!s.live) s.resolving = r.then(() => {}, () => {}).then(() => (s.resolving = undefined));
  return r;
}

async function followLink(s: Session, opts: { range?: string; signal: AbortSignal }): Promise<{ res: Response; url: string }> {
  let r = await upstreamFetch(s, s.upstream, opts);
  for (const ms of s.mode === 'hls' ? streamTiming.firstPlaylistRetryMs : []) {
    if (r.res.status !== 404 && r.res.status < 500) break;
    await r.res.body?.cancel();
    await sleep(ms);
    r = await upstreamFetch(s, s.upstream, opts);
  }
  if (!s.live && r.res.status < 300) s.resolved = r.url;
  return r;
}

const isPlaylistType = (type: string, url: string) => /mpegurl/i.test(type) || /\.m3u8?$/i.test(new URL(url).pathname);

function sendPlaylist(s: Session, reply: FastifyReply, text: string, base: string) {
  return reply
    .header('content-type', 'application/vnd.apple.mpegurl')
    .header('cache-control', 'no-cache')
    .send(rewritePlaylist(text, base, s));
}

/** The main playlist (`url` unset) or a sub-resource of an hls session. */
async function sendPlaylistOrBody(s: Session, url: string | null, req: FastifyRequest, reply: FastifyReply) {
  const vod = !s.live;
  if (url === null && vod && s.playlist) return reply.header('content-type', 'application/vnd.apple.mpegurl').header('cache-control', 'no-cache').send(s.playlist);
  // Movie/episode segments: from the session cache (each fetched once), repaired when they need it.
  if (url !== null && vod && !/\.m3u8?$/i.test(new URL(url).pathname)) {
    const c = await cachedBody(s, url);
    if (isPlaylistType(c.type, url)) return sendPlaylist(s, reply, await fsp.readFile(c.file, 'utf8'), url);
    return sendCached(reply, await playable(s, url, c), req.headers.range);
  }
  const { res, url: at } = await (url === null
    ? fetchMain(s, req, true)
    : upstreamFetch(s, url, { range: req.headers.range as string | undefined, signal: clientSignal(req) }));
  if (!res.ok && res.status !== 206) throw new HttpError(502, `Upstream responded HTTP ${res.status}`);
  if (!isPlaylistType(res.headers.get('content-type') ?? '', at)) return pipe(res, reply);
  const text = await res.text();
  // A finished playlist (or a list of variants) doesn't change: no need to ask the provider again.
  s.playlist = url === null && vod && /#EXT-X-ENDLIST|#EXT-X-STREAM-INF/.test(text) ? rewritePlaylist(text, at, s) : s.playlist;
  return sendPlaylist(s, reply, text, at);
}

/** A cached segment, or the byte range asked for (Safari asks segments with Range). Other ranges: all of it. */
function sendCached(reply: FastifyReply, c: Cached, range = '') {
  reply.header('content-type', c.type).header('accept-ranges', 'bytes');
  const m = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!m || (!m[1] && !m[2])) return reply.header('content-length', c.size).send(fs.createReadStream(c.file));
  const start = m[1] ? Number(m[1]) : Math.max(0, c.size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), c.size - 1) : c.size - 1;
  if (start > end) return reply.code(416).header('content-range', `bytes */${c.size}`).send();
  return reply
    .code(206)
    .header('content-range', `bytes ${start}-${end}/${c.size}`)
    .header('content-length', end - start + 1)
    .send(fs.createReadStream(c.file, { start, end }));
}

/** A cache entry of the session, made once (concurrent requests share it; a failure is forgotten). */
function cached(s: Session, key: string, make: () => Promise<Cached>): Promise<Cached> {
  let p = s.cache.get(key);
  if (!p) {
    p = make();
    s.cache.set(key, p);
    p.catch(() => s.cache.delete(key));
  }
  return p;
}

/** A segment of the session, downloaded once. */
const cachedBody = (s: Session, url: string) => cached(s, url, () => download(s, url));

const readCached = async (s: Session, url: string) => fsp.readFile((await cachedBody(s, url)).file);

/** A segment as the player gets it: repaired when its video timestamps lag its audio (tsfix.ts). */
function playable(s: Session, url: string, c: Cached): Cached | Promise<Cached> {
  if (!s.next.has(url) || s.asIs.has(url)) return c;
  return cached(s, `fixed ${url}`, async () => {
    const after: string[] = [];
    for (let n = s.next.get(url); n && after.length < fixLimits.ahead; n = s.next.get(n)) after.push(n);
    const r = await fixSegment(await fsp.readFile(c.file), { skew: s.skew, count: after.length, read: (i) => readCached(s, after[i - 1]) });
    return r ? saveFixed(s, url, c, r) : servedAsIs(s, url, c);
  });
}

/** Remembers that a segment needs no repair: later requests get its cache file (or a new download) directly. */
function servedAsIs(s: Session, url: string, c: Cached): Cached {
  s.asIs.add(url);
  s.cache.delete(`fixed ${url}`); // not a file of its own: dropping the segment's file must not leave this pointing at it
  return c;
}

async function saveFixed(s: Session, url: string, c: Cached, r: { data: Buffer; skew: number }): Promise<Cached> {
  s.skew ??= r.skew;
  const file = path.join(s.dir!, `f${crypto.randomBytes(4).toString('hex')}`);
  await fsp.writeFile(file, r.data);
  return store(s, `fixed ${url}`, { file, type: c.type, size: r.data.length });
}

/** Counts a finished cache file (the cache stays under its limit). */
function store(s: Session, key: string, c: Cached): Cached {
  s.cached.push({ key, c });
  s.cacheBytes += c.size;
  trimCache(s);
  return c;
}

async function download(s: Session, url: string): Promise<Cached> {
  s.dir ??= fs.mkdtempSync(path.join(os.tmpdir(), 'lumen-'));
  const file = path.join(s.dir, `c${s.cache.size}-${crypto.randomBytes(4).toString('hex')}`);
  for (let i = 1; ; i++) {
    const ac = new AbortController();
    const stop = () => ac.abort(new Error('stream ended'));
    s.ac.signal.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(() => ac.abort(new Error('the provider did not send it in time')), upstreamLimits.segmentMs);
    try {
      const { res } = await upstreamFetch(s, url, { signal: ac.signal });
      if (!res.ok) throw new HttpError(502, `Upstream responded HTTP ${res.status}`);
      await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(file), { signal: ac.signal });
      return store(s, url, { file, type: res.headers.get('content-type') || 'video/mp2t', size: fs.statSync(file).size });
    } catch (err) {
      const e = ac.signal.aborted ? ac.signal.reason : err;
      if (i >= upstreamLimits.tries || s.ended) throw e instanceof HttpError ? e : new HttpError(502, `Upstream error: ${e.message}`);
    } finally {
      clearTimeout(timer);
      s.ac.signal.removeEventListener('abort', stop);
    }
  }
}

/** Over the limit: drop the oldest finished files (never the one just stored). */
function trimCache(s: Session) {
  while (s.cacheBytes > upstreamLimits.cacheLimitBytes && s.cached.length > 1) {
    const { key, c } = s.cached.shift()!;
    s.cache.delete(key);
    s.cacheBytes -= c.size;
    removeDir(c.file);
  }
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
    if (file === 'index.m3u8') return sendPlaylistOrBody(s, null, req, reply);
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
    const { res } = await fetchMain(s, req, s.mode === 'file');
    if (!res.ok && res.status !== 206) throw new HttpError(502, `Upstream responded HTTP ${res.status}`);
    return pipe(res, reply);
  }

  throw new HttpError(404, 'Not found');
}
