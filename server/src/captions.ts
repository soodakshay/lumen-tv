// Live captions: whisper.cpp transcribes the audio of what's playing, ahead of the player.
// ffmpeg decodes 16 kHz mono PCM from the current position; every CHUNK seconds of audio go to whisper-cli,
// whose "[hh:mm:ss.mmm --> hh:mm:ss.mmm]  text" lines become cues. One job at a time (it is CPU-heavy).
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.ts';
import { downloadFile, ffmpegError, getDownload } from './downloads.ts';
import { HttpError } from './http.ts';
import { captionInput } from './stream.ts';

export interface Cue {
  /** Seconds, in the player's time. */
  start: number;
  end: number;
  text: string;
}

interface Job {
  id: string;
  from: number;
  /** Audio transcribed up to here (seconds). */
  at: number;
  cues: Cue[];
  status: 'running' | 'done' | 'failed';
  error: string | null;
  procs: Set<ChildProcess>;
  stopped: boolean;
  polledAt: number;
}

/** Tunables (tests shrink them). */
export const captionTiming = { chunkS: 10, idleMs: 60_000 };

const jobs = new Map<string, Job>();
const RATE = 16_000;

/** Captions work when the whisper model is installed (the Docker image has it). */
export function captionsAvailable(): boolean {
  return fs.existsSync(config.whisperModel);
}

/** "00:01:02.500" → 62.5 */
const secs = (t: string) => t.split(':').reduce((acc, p) => acc * 60 + Number(p), 0);

/** whisper-cli's segment lines → cues, shifted by `offset`. Drops silence/music markers. */
export function parseWhisper(out: string, offset: number): Cue[] {
  const cues: Cue[] = [];
  for (const m of out.matchAll(/^\[(\d+:\d+:[\d.]+) --> (\d+:\d+:[\d.]+)\][ \t]*(.*)$/gm)) {
    const text = m[3].trim();
    if (!text || /^[[(].*[\])]$/.test(text)) continue; // [BLANK_AUDIO], (music), [Music] …
    cues.push({ start: offset + secs(m[1]), end: offset + secs(m[2]), text });
  }
  return cues;
}

/** A WAV header for 16-bit mono PCM. */
function wav(pcm: Buffer): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

function run(job: Job, cmd: string, args: string[]): ChildProcess {
  const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  job.procs.add(p);
  p.on('close', () => job.procs.delete(p));
  return p;
}

function transcribe(job: Job, pcm: Buffer, offset: number): Promise<Cue[]> {
  const file = path.join(os.tmpdir(), `lumen-cap-${job.id}-${Math.round(offset * 1000)}.wav`);
  fs.writeFileSync(file, wav(pcm));
  return new Promise<Cue[]>((resolve, reject) => {
    const p = run(job, config.whisperPath, ['-m', config.whisperModel, '-f', file, '-t', String(config.whisperThreads), '-l', 'en', '-np']);
    let out = '';
    let err = '';
    p.stdout!.on('data', (d) => (out += d));
    p.stderr!.on('data', (d) => (err += d));
    p.on('error', (e) => reject(new Error(`Could not start whisper: ${e.message}`)));
    p.on('close', (code) => (code === 0 ? resolve(parseWhisper(out, offset)) : reject(new Error(err.trim().split('\n').pop() || `whisper stopped (${code})`))));
  }).finally(() => fs.rmSync(file, { force: true }));
}

/** Decodes audio from `from` and transcribes it chunk by chunk until the end, an error, or stop. */
async function work(job: Job, input: string, headers: Record<string, string>) {
  const { 'User-Agent': ua, ...rest } = headers;
  const headerArgs = ua ? ['-user_agent', ua] : [];
  const blob = Object.entries(rest).map(([k, v]) => `${k}: ${v}\r\n`).join('');
  if (blob) headerArgs.push('-headers', blob);
  const ff = run(job, config.ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', ...headerArgs,
    '-ss', String(job.from), '-i', input,
    '-vn', '-ac', '1', '-ar', String(RATE), '-f', 's16le', 'pipe:1',
  ]);
  const chunkBytes = Math.round(captionTiming.chunkS * RATE) * 2;
  let buf = Buffer.alloc(0);
  let ffErr = '';
  ff.stderr!.on('data', (d) => (ffErr = (ffErr + d).slice(-4000)));
  const exited = new Promise<number | null>((resolve) => ff.on('close', resolve));
  ff.on('error', () => {}); // reported via exit code + stderr

  const take = async (pcm: Buffer) => {
    const offset = job.at;
    job.cues.push(...(await transcribe(job, pcm, offset)));
    job.at = offset + pcm.length / 2 / RATE;
  };

  // Read in chunks. Awaiting whisper inside the loop holds ffmpeg back (it decodes far faster).
  for await (const d of ff.stdout!) {
    buf = Buffer.concat([buf, d as Buffer]);
    while (buf.length >= chunkBytes && !job.stopped) {
      const pcm = buf.subarray(0, chunkBytes);
      buf = buf.subarray(chunkBytes);
      await take(pcm);
    }
  }
  const code = await exited;
  if (job.stopped) return;
  // Without the provider link: it carries the access token.
  if (code !== 0) throw new Error(ffmpegError(ffErr.trim().split('\n').pop()!) || `ffmpeg stopped (${code})`);
  if (buf.length >= RATE) await take(buf); // the last partial chunk (≥ 0.5 s)
}

function stop(job: Job) {
  job.stopped = true;
  for (const p of job.procs) p.kill('SIGKILL');
  jobs.delete(job.id);
}

/** Starts captions for a download or a play session, from `from` seconds. Replaces any other job. */
export function startCaptions(b: { downloadId?: string; sessionId?: string; from?: number }): { id: string } {
  if (!captionsAvailable()) throw new HttpError(503, 'Live captions are not installed on this server');
  let source: { input: string; headers: Record<string, string> } | null = null;
  if (b?.downloadId) {
    if (getDownload(String(b.downloadId))?.status !== 'ready') throw new HttpError(404, 'Download not found');
    source = { input: downloadFile(String(b.downloadId)), headers: {} };
  } else if (b?.sessionId) {
    source = captionInput(String(b.sessionId));
    if (!source) throw new HttpError(404, 'No captions for this stream (live TV is not supported yet)');
  } else {
    throw new HttpError(400, 'downloadId or sessionId is required');
  }
  for (const j of [...jobs.values()]) stop(j);
  const from = Math.max(0, Number(b.from) || 0);
  const job: Job = { id: crypto.randomBytes(9).toString('base64url'), from, at: from, cues: [], status: 'running', error: null, procs: new Set(), stopped: false, polledAt: Date.now() };
  jobs.set(job.id, job);
  work(job, source.input, source.headers).then(
    () => {
      if (!job.stopped) job.status = 'done';
    },
    (err: Error) => {
      job.status = 'failed';
      job.error = err.message;
      for (const p of job.procs) p.kill('SIGKILL');
    },
  );
  return { id: job.id };
}

/** Cues ending after `after`, and how far transcription has got. Polling keeps the job alive. */
export function captionsFor(id: string, after = 0) {
  const job = jobs.get(id);
  if (!job) return null;
  job.polledAt = Date.now();
  return { status: job.status, error: job.error, from: job.from, at: job.at, cues: job.cues.filter((c) => c.end > after) };
}

export function stopCaptions(id: string): boolean {
  const job = jobs.get(id);
  if (!job) return false;
  stop(job);
  return true;
}

/** Stops jobs nobody has asked about for captionTiming.idleMs (the player was closed). */
export function captionsIdleTick(now = Date.now()) {
  for (const j of [...jobs.values()]) if (now - j.polledAt > captionTiming.idleMs) stop(j);
}
setInterval(captionsIdleTick, 15_000).unref();

/** Shutdown. */
export function stopAllCaptions() {
  for (const j of [...jobs.values()]) stop(j);
}
