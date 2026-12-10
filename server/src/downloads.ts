// Downloads: movies and episodes saved as MP4 files under DATA_DIR/downloads.
//
// One download runs at a time across all portals, because providers usually allow one stream per MAC.
// ffmpeg copies the video track and converts the first audio track to stereo AAC (the same recipe as the
// live remux), so every file plays on iPhone. `+faststart` puts the index at the front of the file so
// players can start and seek immediately, from the server or from a copy saved on the device.

import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.ts';
import { getSetting, sql } from './db.ts';
import { HttpError, nowSec, sleep } from './http.ts';
import { resolveUpstream, type PlayBody } from './resolve.ts';

/** 'scheduled': a recording waiting for its start time (see recordings.ts). */
export type DownloadStatus = 'queued' | 'scheduled' | 'downloading' | 'ready' | 'failed';
export type DownloadKind = 'vod' | 'episode' | 'recording';

export interface DownloadRow {
  id: string;
  portal_id: number;
  kind: DownloadKind;
  item_id: string;
  title: string;
  subtitle: string | null;
  poster: string | null;
  request: string;
  data: string | null;
  status: DownloadStatus;
  progress: number | null;
  bytes: number | null;
  duration: number | null;
  error: string | null;
  created_at: number;
  start_at: number | null;
  end_at: number | null;
}

export interface Download {
  id: string;
  portalId: number;
  kind: DownloadKind;
  itemId: string;
  title: string;
  subtitle: string | null;
  poster: string | null;
  /** What the client stored for history (episode details), returned as-is. */
  data: unknown;
  /** The play request this download was made from (the app replays it for history/resume). */
  request: PlayBody;
  status: DownloadStatus;
  /** 0–1 while downloading, when the length is known. */
  progress: number | null;
  bytes: number | null;
  /** Bytes per second over the last progress interval, while downloading. */
  speed: number | null;
  /** Queued, but outside the download hours (and not started with Start now). */
  waiting: boolean;
  /** Seconds. */
  duration: number | null;
  error: string | null;
  createdAt: number;
  /** Recordings: when recording starts and stops (unix seconds); null for other downloads. */
  startAt: number | null;
  endAt: number | null;
}

export interface NewDownload {
  request: PlayBody;
  itemId: string;
  title: string;
  subtitle?: string | null;
  poster?: string | null;
  data?: unknown;
}

/** Tunables (tests shrink them). */
export const downloadLimits = {
  /**
   * Space always kept free on the data disk: downloads are refused, or stopped part-way, rather than
   * go below it (DOWNLOAD_MIN_FREE_GB, default 5 GB).
   */
  minFreeBytes: config.downloadMinFreeGb * 1024 ** 3,
  /** How often progress is written to the database. */
  progressEveryMs: 2000,
  /** A download whose position hasn't moved for this long is stopped (and can be retried). */
  stallMs: 3 * 60_000,
  /** Tries per download (a fresh portal link each time) before it shows as failed. */
  attempts: 2,
  /** Pause between tries. */
  retryDelayMs: 30_000,
};

/** Most downloads allowed at once (Settings → Downloads at once). */
export const MAX_CONCURRENT_DOWNLOADS = 3;

/** How many downloads run at once: the `downloadConcurrency` setting, 1–3 (default 1). */
export function downloadConcurrency(): number {
  const n = Math.round(Number(getSetting('downloadConcurrency', 1)));
  return n >= 1 ? Math.min(n, MAX_CONCURRENT_DOWNLOADS) : 1;
}

export const downloadsDir = () => path.join(config.dataDir, 'downloads');
export const downloadFile = (id: string) => path.join(downloadsDir(), `${id}.mp4`);
export const partFile = (id: string) => path.join(downloadsDir(), `${id}.part.mp4`);

/** `stopEarly`: a recording asked to stop now and keep what it has (cancelled = abandon). */
export type Job = { id: string; proc: ChildProcess | null; cancelled: boolean; stopEarly?: boolean; recording?: boolean; done: Promise<void> };
/** Running downloads and recordings (recordings count toward the "at once" limit too). */
export const active = new Map<string, Job>();
/** Current speed of running downloads (bytes/s); in memory only. */
const speeds = new Map<string, number>();
/** Queued downloads the user started outside the download hours (Start now); in memory only. */
const startNow = new Set<string>();
let windowTimer: ReturnType<typeof setInterval> | undefined;

/** Hours (server time, 0–23) when queued downloads may start; `start` > `end` wraps past midnight. */
export interface DownloadWindow {
  start: number;
  end: number;
}

/** The `downloadWindow` setting, or null for any time. */
export function downloadWindow(): DownloadWindow | null {
  const w = getSetting<DownloadWindow | null>('downloadWindow', null);
  return w && Number.isInteger(w.start) && Number.isInteger(w.end) && w.start !== w.end ? w : null;
}

export function inWindow(w = downloadWindow(), at = new Date()): boolean {
  if (!w) return true;
  const h = at.getHours();
  return w.start < w.end ? h >= w.start && h < w.end : h >= w.start || h < w.end;
}

/** Starts a queued download now, even outside the download hours. */
export function startDownloadNow(id: string): Download | null {
  const row = getRow(id);
  if (!row) return null;
  if (row.status === 'queued') {
    startNow.add(id);
    pump();
  }
  return getDownload(id);
}
/** Set by stopDownloads (shutdown) so cancelled jobs don't start queued ones; cleared by initDownloads. */
let queueStopped = false;

export const getRow = (id: string) => sql.get<DownloadRow>('SELECT * FROM downloads WHERE id = ?', [id]);

function toDownload(r: DownloadRow): Download {
  let data: unknown = null;
  try {
    data = r.data ? JSON.parse(r.data) : null;
  } catch {
    /* stored by an older build: ignore */
  }
  return {
    id: r.id,
    portalId: r.portal_id,
    kind: r.kind,
    itemId: r.item_id,
    title: r.title,
    subtitle: r.subtitle,
    poster: r.poster,
    data,
    request: JSON.parse(r.request),
    status: r.status,
    progress: r.progress,
    bytes: r.bytes,
    speed: r.status === 'downloading' ? (speeds.get(r.id) ?? null) : null,
    waiting: r.status === 'queued' && !startNow.has(r.id) && !inWindow(),
    duration: r.duration,
    error: r.error,
    createdAt: r.created_at,
    startAt: r.start_at ?? null,
    endAt: r.end_at ?? null,
  };
}

export function update(id: string, fields: Partial<Pick<DownloadRow, 'status' | 'progress' | 'bytes' | 'duration' | 'error'>>) {
  const keys = Object.keys(fields) as (keyof typeof fields)[];
  sql.run(`UPDATE downloads SET ${keys.map((k) => `${k} = :${k}`).join(', ')} WHERE id = :id`, { ...fields, id });
}

/** Files of a recording in progress: one MPEG-TS piece per connection (`<id>.rec<n>.ts`). */
export const recordingPieces = (id: string) =>
  fs
    .readdirSync(downloadsDir())
    .filter((f) => f.startsWith(`${id}.rec`) && f.endsWith('.ts'))
    .sort((a, b) => Number(a.slice(id.length + 4, -3)) - Number(b.slice(id.length + 4, -3)))
    .map((f) => path.join(downloadsDir(), f));

function removeFiles(id: string) {
  fs.rmSync(downloadFile(id), { force: true });
  fs.rmSync(partFile(id), { force: true });
  for (const f of recordingPieces(id)) fs.rmSync(f, { force: true });
}

/** Free bytes on the downloads volume (null when the platform can't tell). */
export function freeBytes(): number | null {
  try {
    const s = fs.statfsSync(downloadsDir());
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}

export const gb = (n: number) => `${(n / 1024 ** 3).toFixed(1)} GB`;

/** Throws when the disk is already down to the reserve. */
export function checkSpace() {
  const free = freeBytes();
  if (free !== null && free < downloadLimits.minFreeBytes) {
    throw new HttpError(507, `Not enough free space on the server: ${gb(free)} left, and ${gb(downloadLimits.minFreeBytes)} is always kept free. Delete some downloads first.`);
  }
}

export function listDownloads(): Download[] {
  return sql.all<DownloadRow>('SELECT * FROM downloads ORDER BY created_at DESC, rowid DESC').map(toDownload);
}

export function getDownload(id: string): Download | null {
  const r = getRow(id);
  return r ? toDownload(r) : null;
}

/** Queues a movie or episode. Adding something already queued or saved returns it; a failed one is retried. */
export function addDownload(portalId: number, b: NewDownload): Download {
  const kind = b?.request?.kind;
  if (kind !== 'vod' && kind !== 'episode') throw new HttpError(400, 'Only movies and episodes can be downloaded');
  if (!b.itemId || !String(b.title ?? '').trim()) throw new HttpError(400, 'itemId and title are required');
  if (!sql.get('SELECT 1 FROM portals WHERE id = ?', [portalId])) throw new HttpError(404, 'Portal not found');
  fs.mkdirSync(downloadsDir(), { recursive: true });

  const existing = sql.get<DownloadRow>('SELECT * FROM downloads WHERE portal_id = ? AND kind = ? AND item_id = ?', [
    portalId,
    kind,
    String(b.itemId),
  ]);
  if (existing && existing.status !== 'failed') return toDownload(existing);
  checkSpace();
  if (existing) return retryDownload(existing.id)!;

  const id = crypto.randomBytes(9).toString('base64url');
  sql.run(
    `INSERT INTO downloads (id, portal_id, kind, item_id, title, subtitle, poster, request, data, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
    [id, portalId, kind, String(b.itemId), String(b.title).trim(), b.subtitle ?? null, b.poster ?? null, b.request, b.data ?? null, nowSec()],
  );
  pump();
  return getDownload(id)!;
}

export function retryDownload(id: string): Download | null {
  const r = getRow(id);
  if (!r) return null;
  if (r.kind === 'recording') throw new HttpError(400, "A recording can't be retried: the program has aired");
  if (r.status === 'failed') {
    update(id, { status: 'queued', progress: null, error: null });
    pump();
  }
  return getDownload(id);
}

/** Deletes a download: cancels it if it is running and removes its file. */
export function removeDownload(id: string): boolean {
  if (!getRow(id)) return false;
  sql.run('DELETE FROM downloads WHERE id = ?', [id]);
  const job = active.get(id);
  if (job) cancel(job);
  startNow.delete(id);
  removeFiles(id);
  return true;
}

export function cancel(job: Job) {
  job.cancelled = true;
  job.proc?.kill('SIGKILL');
}

/** Starts queued downloads (oldest first) until the concurrency limit is reached. */
export function pump() {
  const open = inWindow();
  while (!queueStopped && active.size < downloadConcurrency()) {
    // Outside the download hours only downloads started with Start now may run.
    const next = open
      ? sql.get<DownloadRow>("SELECT * FROM downloads WHERE status = 'queued' ORDER BY created_at, rowid LIMIT 1")
      : sql.all<DownloadRow>("SELECT * FROM downloads WHERE status = 'queued' ORDER BY created_at, rowid").find((r) => startNow.has(r.id));
    if (!next) return;
    const job: Job = { id: next.id, proc: null, cancelled: false, done: Promise.resolve() };
    active.set(job.id, job);
    update(next.id, { status: 'downloading', progress: null, bytes: null, error: null });
    job.done = run(next, job)
      .catch((err: Error) => {
        fs.rmSync(partFile(job.id), { force: true });
        update(job.id, { status: 'failed', error: err.message });
      })
      .finally(() => {
        if (active.get(job.id) === job) active.delete(job.id); // not when paused for a recording and restarted since
        speeds.delete(job.id);
        startNow.delete(job.id);
        pump();
      });
  }
}

/** Resolves when no download is running: for tests and shutdown. */
export async function activeDownloadDone() {
  while (active.size) await Promise.all([...active.values()].map((j) => j.done));
}

async function run(row: DownloadRow, job: Job) {
  fs.mkdirSync(downloadsDir(), { recursive: true });
  for (let attempt = 1; ; attempt++) {
    // Checked on every try: queued downloads may start long after they were added.
    checkSpace();
    const { upstream, headers } = await resolveUpstream(row.portal_id, JSON.parse(row.request));
    if (job.cancelled) return;
    try {
      await ffmpegToMp4(row.id, upstream, headers, job);
      break;
    } catch (err) {
      // Providers often refuse or time out one attempt (e.g. while another stream is starting): try again.
      if (attempt >= downloadLimits.attempts) throw err;
      fs.rmSync(partFile(row.id), { force: true });
      update(row.id, { progress: null, bytes: null, error: `Retrying: ${(err as Error).message}` });
      await sleep(downloadLimits.retryDelayMs);
      if (job.cancelled) return;
    }
  }
  if (job.cancelled) return;
  fs.renameSync(partFile(row.id), downloadFile(row.id));
  update(row.id, { status: 'ready', progress: 1, bytes: fs.statSync(downloadFile(row.id)).size, error: null });
}

/** The ffmpeg command line for one download (exported for manual checks against a real ffmpeg). */
export function ffmpegArgs(out: string, upstream: string, headers: Record<string, string>): string[] {
  const { 'User-Agent': ua, ...rest } = headers;
  const headerBlob = Object.entries(rest)
    .map(([k, v]) => `${k}: ${v}\r\n`)
    .join('');
  return [
    '-hide_banner',
    '-nostats',
    '-loglevel', 'info',
    '-progress', 'pipe:1',
    '-y',
    // Not -reconnect_streamed: with responses that lack a Content-Length it re-fetches at every EOF forever.
    '-reconnect', '1',
    '-reconnect_on_network_error', '1',
    '-reconnect_delay_max', '10',
    '-user_agent', String(ua),
    '-headers', headerBlob,
    '-i', upstream,
    '-map', '0:v:0?',
    '-map', '0:a?', // every audio track (the player can switch; the first stays the default)
    '-c:v', 'copy',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ac', '2',
    '-movflags', '+faststart',
    '-f', 'mp4',
    out,
  ];
}

/**
 * ffmpeg's last error lines, without the provider's stream URL (it carries the access token).
 * "Error opening input file http://…" → a plain sentence.
 */
export function ffmpegError(tail: string): string {
  const clean = tail.replace(/https?:\/\/\S+?(?=[.,:]?(\s|$))/g, '<stream>');
  const opening = /Error opening input[^:]*:\s*(.+)$/.exec(clean);
  return opening ? `The provider didn't open the stream (${opening[1].trim()}).` : clean;
}

function ffmpegToMp4(id: string, upstream: string, headers: Record<string, string>, job: Job): Promise<void> {
  return runFfmpeg(id, ffmpegArgs(partFile(id), upstream, headers), job);
}

/**
 * Runs one ffmpeg (with `-progress pipe:1`) for a download or recording: progress, size and speed are written
 * to its row; it's stopped when the disk reaches the reserve or the position stops moving. Resolves on exit 0
 * or when the job was cancelled / stopped early.
 * `progress(at, duration)`: 0–1 for the row (default: position / input duration); `baseBytes`: added to the size.
 */
export function runFfmpeg(
  id: string,
  args: string[],
  job: Job,
  opts: { progress?: (at: number, duration: number) => number | null; baseBytes?: number } = {},
): Promise<void> {
  const progressOf = opts.progress ?? ((at: number, duration: number) => (duration ? Math.min(0.99, Math.max(0, at / duration)) : null));
  const baseBytes = opts.baseBytes ?? 0;
  return new Promise((resolve, reject) => {
    const proc = spawn(config.ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    job.proc = proc;
    let stderr = '';
    let duration = 0;
    let lastWrite = 0;
    let lastBytes = 0;
    let lastBytesAt = Date.now();
    let pending = '';
    let position = -1;
    let movedAt = Date.now();
    let stopped: string | null = null;
    const stop = (reason: string) => {
      stopped = reason;
      proc.kill('SIGKILL');
    };
    const watchdog = setInterval(() => {
      const free = freeBytes();
      if (free !== null && free < downloadLimits.minFreeBytes) {
        return stop(`Stopped: the server is down to ${gb(free)} free (${gb(downloadLimits.minFreeBytes)} is always kept free). Delete some downloads, then Retry.`);
      }
      if (Date.now() - movedAt >= downloadLimits.stallMs) {
        stop(`The download stalled (no data for ${Math.round(downloadLimits.stallMs / 1000)}s). Tap Retry.`);
      }
    }, Math.min(10_000, downloadLimits.stallMs / 4));

    proc.stderr!.on('data', (d) => {
      stderr = (stderr + d.toString()).slice(-4000);
      const m = !duration && !opts.progress && /Duration: (\d+):(\d\d):(\d\d(?:\.\d+)?)/.exec(stderr);
      if (m) {
        duration = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
        update(id, { duration });
      }
    });

    // -progress writes key=value lines: out_time_us (position written so far) and total_size (bytes).
    proc.stdout!.on('data', (d) => {
      const lines = (pending + d.toString()).split('\n');
      pending = lines.pop()!;
      const kv = Object.fromEntries(lines.map((l) => l.split('=').map((s) => s.trim())));
      const at = Number(kv.out_time_us) / 1e6;
      if (!Number.isFinite(at)) return;
      if (at > position) {
        position = at;
        movedAt = Date.now();
      }
      if (Date.now() - lastWrite < downloadLimits.progressEveryMs) return;
      lastWrite = Date.now();
      const bytes = Number(kv.total_size) || null;
      if (bytes) {
        speeds.set(id, (Math.max(0, bytes - lastBytes) * 1000) / Math.max(1, lastWrite - lastBytesAt));
        lastBytes = bytes;
        lastBytesAt = lastWrite;
      }
      update(id, { progress: progressOf(at, duration), bytes: bytes && bytes + baseBytes });
    });

    proc.on('error', (err) => {
      clearInterval(watchdog);
      reject(new Error(`Could not start ffmpeg: ${err.message}`));
    });
    proc.on('exit', (code, signal) => {
      clearInterval(watchdog);
      if (code === 0 || job.cancelled || job.stopEarly) return resolve();
      if (stopped) return reject(new Error(stopped));
      const tail = stderr.trim().split('\n').slice(-2).join(' ').trim();
      reject(new Error(tail ? ffmpegError(tail) : `ffmpeg stopped (${code ?? signal})`));
    });
  });
}

/**
 * On startup: interrupted downloads go back to the queue, leftover partial files and files whose
 * download was deleted (e.g. with its portal) are removed, then the queue starts.
 */
export function initDownloads() {
  queueStopped = false;
  fs.mkdirSync(downloadsDir(), { recursive: true });
  sql.run("UPDATE downloads SET status = 'queued', progress = NULL WHERE status = 'downloading' AND kind != 'recording'");
  // Interrupted recordings carry on (or are finished) by the recording timer; their pieces are kept.
  sql.run("UPDATE downloads SET status = 'scheduled' WHERE status = 'downloading' AND kind = 'recording'");
  const known = new Set(sql.all<{ id: string }>('SELECT id FROM downloads').map((r) => r.id));
  const recording = new Set(sql.all<{ id: string }>("SELECT id FROM downloads WHERE status = 'scheduled'").map((r) => r.id));
  for (const f of fs.readdirSync(downloadsDir())) {
    const piece = /^(.+)\.rec\d+\.ts$/.exec(f);
    if (piece && recording.has(piece[1])) continue;
    const id = f.replace(/(\.part)?\.mp4$/, '');
    if (f.endsWith('.part.mp4') || !known.has(id)) fs.rmSync(path.join(downloadsDir(), f), { force: true });
  }
  // Starts waiting downloads when the download hours begin.
  clearInterval(windowTimer);
  windowTimer = setInterval(pump, 60_000);
  windowTimer.unref();
  pump();
}

/** Stops every running ffmpeg (shutdown). Those downloads restart from the beginning on the next launch. */
export function stopDownloads() {
  queueStopped = true;
  clearInterval(windowTimer);
  for (const job of active.values()) cancel(job);
}
