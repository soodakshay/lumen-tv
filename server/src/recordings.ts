// Recordings: live TV saved on the server between two times, like a download (kind 'recording').
//
//  - Scheduled rows wait (status 'scheduled'); a timer starts them at start_at. A recording that starts while
//    the "at once" limit is full puts the newest running download back in the queue (providers usually allow
//    one stream per MAC, and a program can't be recorded later).
//  - ffmpeg writes MPEG-TS pieces (<id>.rec<n>.ts). When the provider drops the stream, a new link is fetched
//    and a new piece starts, until end_at. Stop keeps what was recorded so far.
//  - At the end the pieces are joined (concat demuxer, stream copy) into <id>.mp4 with +faststart.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sql } from './db.ts';
import {
  active,
  cancel,
  checkSpace,
  downloadConcurrency,
  downloadFile,
  downloadsDir,
  getDownload,
  getRow,
  partFile,
  pump,
  recordingPieces,
  runFfmpeg,
  update,
  type Download,
  type DownloadRow,
  type Job,
} from './downloads.ts';
import { HttpError, nowSec, sleep } from './http.ts';
import { resolveUpstream } from './resolve.ts';

/** Tunables (tests shrink them). */
export const recordingTiming = {
  /** How often scheduled recordings are checked. */
  tickMs: 10_000,
  /** Pause before reconnecting after the stream dropped. */
  reconnectMs: 10_000,
  /** Longest recording. */
  maxSeconds: 8 * 3600,
};

let timer: ReturnType<typeof setInterval> | undefined;
/** Recordings whose pieces are being joined: Stop no longer applies. */
const joining = new Set<string>();

export interface NewRecording {
  channelId: string;
  /** Unix seconds; a start in the past means now. */
  start: number;
  end: number;
  title: string;
  subtitle?: string | null;
  poster?: string | null;
}

/** Schedules a recording of a channel (or starts it, when `start` has passed). */
export function addRecording(portalId: number, b: NewRecording): Download {
  const channelId = String(b?.channelId ?? '');
  const now = nowSec();
  const start = Math.max(Math.floor(Number(b?.start)), now);
  const end = Math.floor(Number(b?.end));
  if (!channelId || !String(b.title ?? '').trim()) throw new HttpError(400, 'channelId and title are required');
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new HttpError(400, 'end must be after start (and in the future)');
  if (end - start > recordingTiming.maxSeconds) throw new HttpError(400, `A recording can be at most ${recordingTiming.maxSeconds / 3600} hours`);
  if (!sql.get('SELECT 1 FROM portals WHERE id = ?', [portalId])) throw new HttpError(404, 'Portal not found');
  if (!sql.get('SELECT 1 FROM channels WHERE portal_id = ? AND id = ?', [portalId, channelId])) throw new HttpError(404, 'Channel not found');
  fs.mkdirSync(downloadsDir(), { recursive: true });

  // The same program twice is the same recording (item id = channel + requested start).
  const itemId = `${channelId}:${Math.floor(Number(b.start))}`;
  const existing = sql.get<DownloadRow>("SELECT * FROM downloads WHERE portal_id = ? AND kind = 'recording' AND item_id = ?", [portalId, itemId]);
  if (existing && existing.status !== 'failed') return getDownload(existing.id)!;
  checkSpace();
  if (existing) sql.run('DELETE FROM downloads WHERE id = ?', [existing.id]);

  const id = crypto.randomBytes(9).toString('base64url');
  sql.run(
    `INSERT INTO downloads (id, portal_id, kind, item_id, title, subtitle, poster, request, status, duration, created_at, start_at, end_at)
     VALUES (?, ?, 'recording', ?, ?, ?, ?, ?, 'scheduled', ?, ?, ?, ?)`,
    [id, portalId, itemId, String(b.title).trim(), b.subtitle ?? null, b.poster ?? null, JSON.stringify({ kind: 'live', id: channelId }), end - start, now, start, end],
  );
  recordingTick();
  return getDownload(id)!;
}

/** Stops a running recording and keeps what it has; a scheduled one is cancelled (deleted → null). */
export function stopRecording(id: string): Download | null {
  const row = getRow(id);
  if (!row || row.kind !== 'recording') throw new HttpError(404, 'Recording not found');
  const job = active.get(id);
  if (job && joining.has(id)) return getDownload(id);
  if (job) {
    job.stopEarly = true;
    job.proc?.kill('SIGKILL');
  } else if (row.status === 'scheduled') {
    sql.run('DELETE FROM downloads WHERE id = ?', [id]);
    for (const f of recordingPieces(id)) fs.rmSync(f, { force: true });
    return null;
  }
  return getDownload(id);
}

/** Starts recordings whose time has come; finishes ones whose time passed while the server was down. */
export function recordingTick(now = nowSec()) {
  const due = sql.all<DownloadRow>("SELECT * FROM downloads WHERE kind = 'recording' AND status = 'scheduled' AND start_at <= ?", [now]);
  for (const row of due) start(row); // start() marks it 'downloading' at once
}

/** Makes room under the "at once" limit: the newest running downloads go back to the queue. */
function makeRoom() {
  const downloads = [...active.values()].filter((j) => !j.recording).reverse();
  while (active.size >= downloadConcurrency() && downloads.length) {
    const job = downloads.shift()!;
    cancel(job);
    active.delete(job.id);
    fs.rmSync(partFile(job.id), { force: true });
    update(job.id, { status: 'queued', progress: null, bytes: null, error: 'Paused for a recording' });
  }
}

function start(row: DownloadRow) {
  makeRoom();
  const job: Job = { id: row.id, proc: null, cancelled: false, recording: true, done: Promise.resolve() };
  active.set(row.id, job);
  update(row.id, { status: 'downloading', error: null });
  job.done = record(row, job)
    .catch((err: Error) => update(row.id, { status: 'failed', error: err.message }))
    .finally(() => {
      active.delete(row.id);
      pump();
    });
}

async function record(row: DownloadRow, job: Job) {
  const end = row.end_at!;
  const total = end - row.start_at!;
  let lastError: string | null = null;
  while (!job.cancelled && !job.stopEarly && end - nowSec() > 2) {
    const pieces = recordingPieces(row.id);
    const out = path.join(downloadsDir(), `${row.id}.rec${pieces.length}.ts`);
    const baseBytes = pieces.reduce((n, f) => n + fs.statSync(f).size, 0);
    try {
      checkSpace();
    } catch (err) {
      lastError = (err as Error).message; // disk full: keep what was recorded
      break;
    }
    try {
      const { upstream, headers } = await resolveUpstream(row.portal_id, JSON.parse(row.request));
      if (job.cancelled || job.stopEarly) break;
      const progress = () => Math.min(0.99, Math.max(0, (nowSec() - row.start_at!) / total));
      await runFfmpeg(row.id, recordArgs(out, upstream, headers, end - nowSec()), job, { progress, baseBytes });
      lastError = null;
    } catch (err) {
      lastError = (err as Error).message;
    }
    if (job.cancelled || job.stopEarly || end - nowSec() <= 2) break;
    // The stream ended early or dropped: reconnect for the rest.
    update(row.id, { error: `Reconnecting${lastError ? `: ${lastError}` : ''}` });
    await sleep(recordingTiming.reconnectMs);
  }
  if (job.cancelled) return; // deleted, or the server is shutting down (it carries on after a restart)
  await finish(row.id, job, lastError);
}

/** Joins the pieces into the MP4 (or fails when nothing was recorded). */
async function finish(id: string, job: Job, lastError: string | null) {
  const pieces = recordingPieces(id).filter((f) => fs.statSync(f).size > 0);
  if (!pieces.length) {
    for (const f of recordingPieces(id)) fs.rmSync(f, { force: true });
    throw new Error(lastError ?? 'Nothing was recorded');
  }
  update(id, { error: null });
  const list = path.join(downloadsDir(), `${id}.concat.txt`);
  fs.writeFileSync(list, pieces.map((f) => `file '${f.replace(/'/g, "'\\''")}'\n`).join(''));
  joining.add(id);
  try {
    job.stopEarly = false; // the join itself runs to the end
    await runFfmpeg(id, joinArgs(list, partFile(id)), job, { progress: () => 0.99 });
  } finally {
    joining.delete(id);
    fs.rmSync(list, { force: true });
  }
  if (job.cancelled) return;
  fs.renameSync(partFile(id), downloadFile(id));
  for (const f of pieces) fs.rmSync(f, { force: true });
  update(id, { status: 'ready', progress: 1, bytes: fs.statSync(downloadFile(id)).size, error: null });
}

/** ffmpeg for one piece: the live stream for `seconds`, video copied, every audio track to stereo AAC, MPEG-TS. */
export function recordArgs(out: string, upstream: string, headers: Record<string, string>, seconds: number): string[] {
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
    '-reconnect', '1',
    '-reconnect_streamed', '1', // live: reconnect when the connection closes (bounded by -t)
    '-reconnect_on_network_error', '1',
    '-reconnect_delay_max', '10',
    '-user_agent', String(ua),
    '-headers', headerBlob,
    '-fflags', '+genpts+discardcorrupt',
    '-i', upstream,
    '-t', String(seconds),
    '-map', '0:v:0?',
    '-map', '0:a?',
    '-c:v', 'copy',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ac', '2',
    '-f', 'mpegts',
    out,
  ];
}

/** ffmpeg joining the pieces (listed in a concat file) into one MP4 that starts and seeks at once. */
export function joinArgs(list: string, out: string): string[] {
  return [
    '-hide_banner',
    '-nostats',
    '-loglevel', 'info',
    '-progress', 'pipe:1',
    '-y',
    '-f', 'concat',
    '-safe', '0',
    '-i', list,
    '-map', '0:v:0?',
    '-map', '0:a?',
    '-c', 'copy',
    '-movflags', '+faststart',
    '-f', 'mp4',
    out,
  ];
}

/** Starts the recording timer (and anything due now). */
export function initRecordings() {
  clearInterval(timer);
  timer = setInterval(recordingTick, recordingTiming.tickMs);
  timer.unref();
  recordingTick();
}

export function stopRecordings() {
  clearInterval(timer);
}
