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

const FRAME = RATE / 50; // 20 ms
/** RMS of 16-bit PCM below this is silence (about -50 dBFS). */
const QUIET = 100;

/**
 * Where sound starts in a chunk of 16-bit mono PCM (seconds, 0.15 s early), or null when it is all silence.
 * whisper stretches the first line of its input back to the start of it, so a line spoken 5 s into a chunk
 * was captioned 5 s early; the chunk is cut here first. "Sound" is the first 20 ms frame louder than a
 * tenth of the loudest one (constant background noise just means no cut).
 */
export function soundStart(pcm: Buffer): number | null {
  const rms = frameRms(pcm);
  const peak = Math.max(0, ...rms);
  if (peak < QUIET) return null;
  const first = rms.findIndex((r) => r >= Math.max(QUIET, peak / 10));
  return Math.max(0, first * 0.02 - 0.15);
}

/** RMS of each whole 20 ms frame of 16-bit mono PCM. */
function frameRms(pcm: Buffer): number[] {
  const rms: number[] = [];
  for (let at = 0; at + FRAME * 2 <= pcm.length; at += FRAME * 2) {
    let sum = 0;
    for (let i = at; i < at + FRAME * 2; i += 2) sum += pcm.readInt16LE(i) ** 2;
    rms.push(Math.sqrt(sum / FRAME));
  }
  return rms;
}

/**
 * Where (bytes) a pause of 1 s or more starts, if it starts within the first 2 s of `pcm` (which begins with
 * sound); null otherwise. A job starting at the end of a line gets such a chunk: that bit of a line, a pause,
 * the next line. whisper then put the next line at the chunk's start, seconds early, so the bit is transcribed
 * on its own.
 */
export function firstPause(pcm: Buffer): number | null {
  const rms = frameRms(pcm);
  const loud = Math.max(QUIET, Math.max(0, ...rms) / 10);
  for (let i = 1; i <= 100; i++) {
    let n = 0;
    while (n < 50 && i + n < rms.length && rms[i + n] < loud) n++;
    if (n === 50) return i * FRAME * 2;
  }
  return null;
}

/** Frames (20 ms) in the window chunkEnd looks for quiet in: 200 ms. */
const WINDOW = 10;

/**
 * Where to end the next chunk (bytes): the middle of the quietest 200 ms between 0.7 and 1.3 chunk lengths
 * (`pcm` holds at least that much), or the chunk length when nothing there is quieter (steady sound). Cutting
 * at a fixed length split lines in two: the next chunk then began with the end of one line, and whisper put
 * the following line at the start of that chunk, seconds early.
 */
export function chunkEnd(pcm: Buffer, chunkBytes: number): number {
  const target = Math.round(chunkBytes / (FRAME * 2));
  const lo = Math.round(target * 0.7);
  const rms = frameRms(pcm.subarray(0, Math.round(target * 1.3) * FRAME * 2));
  let best = target - WINDOW / 2;
  let bestSum = Infinity;
  for (let w = lo; w + WINDOW <= rms.length; w++) {
    let sum = 0;
    for (let f = w; f < w + WINDOW; f++) sum += rms[f];
    const nearer = Math.abs(w + WINDOW / 2 - target) < Math.abs(best + WINDOW / 2 - target);
    if (sum < bestSum || (sum === bestSum && nearer)) [best, bestSum] = [w, sum];
  }
  return (best + WINDOW / 2) * FRAME * 2;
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
async function work(job: Job, input: string) {
  // A download, or the player's stream through this server: never the provider directly, see captionInput().
  const ff = run(job, config.ffmpegPath, [
    '-hide_banner', '-loglevel', 'error',
    // Segments through this server's proxy have URLs without a .ts extension, which ffmpeg's HLS reader refuses.
    // -dts_delta_threshold: a seek to just after a segment start lands in the segment before (ffmpeg backs up
    // 0.13 s for B-frames); with 10 s segments its first packet is then over ffmpeg's default 10 s "discontinuity"
    // limit from the target, and ffmpeg shifted the audio by a whole segment: captions 10 s late. Players follow
    // the timestamps as they are, so captions must too.
    ...(input.endsWith('.m3u8') ? ['-extension_picky', '0', '-dts_delta_threshold', '30'] : []),
    '-ss', String(job.from), '-i', input,
    // Cue times count PCM samples, so the audio must follow its timestamps: fill gaps (dropped or corrupt
    // packets, common in provider streams) and a late start with silence. Without it captions ran ahead
    // of the video by the total of the gaps, further with every one.
    '-vn', '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', String(RATE), '-f', 's16le', 'pipe:1',
  ]);
  const chunkBytes = Math.round(captionTiming.chunkS * RATE) * 2;
  const lookBytes = Math.round(captionTiming.chunkS * 1.3 * RATE) * 2; // enough to choose where to cut
  let buf = Buffer.alloc(0);
  let ffErr = '';
  ff.stderr!.on('data', (d) => (ffErr = (ffErr + d).slice(-4000)));
  const exited = new Promise<number | null>((resolve) => ff.on('close', resolve));
  ff.on('error', () => {}); // reported via exit code + stderr

  /** Transcribes the sound in `pcm`, which starts `offset` s in: from where the sound starts, a bit before a pause alone. */
  const say = async (pcm: Buffer, offset: number): Promise<void> => {
    const start = soundStart(pcm);
    if (start === null) return; // silence: nothing to say (whisper makes up lines like "You" for it)
    const skip = Math.round(start * RATE) * 2;
    const sound = pcm.subarray(skip);
    const at = offset + skip / 2 / RATE;
    const pause = firstPause(sound);
    if (pause === null) {
      job.cues.push(...(await transcribe(job, sound, at)));
      return;
    }
    job.cues.push(...(await transcribe(job, sound.subarray(0, pause), at)));
    return say(sound.subarray(pause), at + pause / 2 / RATE);
  };
  const take = async (pcm: Buffer) => {
    const offset = job.at;
    await say(pcm, offset);
    job.at = offset + pcm.length / 2 / RATE;
  };

  // Read in chunks. Awaiting whisper inside the loop holds ffmpeg back (it decodes far faster).
  for await (const d of ff.stdout!) {
    buf = Buffer.concat([buf, d as Buffer]);
    while (buf.length >= lookBytes && !job.stopped) {
      const cut = chunkEnd(buf, chunkBytes);
      const pcm = buf.subarray(0, cut);
      buf = buf.subarray(cut);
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
  let input: string | null = null;
  if (b?.downloadId) {
    if (getDownload(String(b.downloadId))?.status !== 'ready') throw new HttpError(404, 'Download not found');
    input = downloadFile(String(b.downloadId));
  } else if (b?.sessionId) {
    // Gone (410, e.g. the server restarted): the app then asks for the stream again, which gives a new session.
    // Replaced by a stream started elsewhere (409): it doesn't, or the two would take the stream from each other.
    input = captionInput(String(b.sessionId));
    if (!input) throw new HttpError(404, 'No captions for live TV yet');
  } else {
    throw new HttpError(400, 'downloadId or sessionId is required');
  }
  for (const j of [...jobs.values()]) stop(j);
  const from = Math.max(0, Number(b.from) || 0);
  const job: Job = { id: crypto.randomBytes(9).toString('base64url'), from, at: from, cues: [], status: 'running', error: null, procs: new Set(), stopped: false, polledAt: Date.now() };
  jobs.set(job.id, job);
  work(job, input).then(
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
