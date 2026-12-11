#!/usr/bin/env node
// Stand-in for ffmpeg in tests. Behaviour is chosen by FAKE_FFMPEG:
//   ok (default) — writes index.m3u8 + one segment, then stays alive until killed
//   fail        — prints an error to stderr and exits 1
//   silent-fail — exits 1 with no stderr
//   slow        — never writes a playlist (to test timeouts)
//   empty       — writes a playlist with no segments yet
//   crash       — killed by a signal (no exit code)
// Remux mode ok prints an input listing with audio streams (FAKE_FFMPEG_AUDIO); FAKE_FFMPEG_RUNS=<file> logs each run's args.
// Downloads (output ends in .mp4), mode ok: prints the input Duration (unless FAKE_FFMPEG_NODURATION)
// and -progress lines on stdout in three chunks, writes the file, exits 0. slow: never finishes.
// `-version` exits 0 unless FAKE_FFMPEG=no-version.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const mode = process.env.FAKE_FFMPEG ?? 'ok';
if (args[0] === '-version') process.exit(mode === 'no-version' ? 1 : 0);
if (process.env.FAKE_FFMPEG_ARGS) fs.writeFileSync(process.env.FAKE_FFMPEG_ARGS, JSON.stringify(args));

const out = args[args.length - 1];
if (process.env.FAKE_FFMPEG_RUNS) fs.appendFileSync(process.env.FAKE_FFMPEG_RUNS, JSON.stringify(args) + '\n');
// Recording pieces (output ends in .ts, -f mpegts): FAKE_FFMPEG_REC = ok (default: one progress line, writes
// "TS:<seconds after -t>", exits 0) · hang (writes, then waits to be killed) · empty (an empty file, exit 0) · fail.
if (out.endsWith('.ts') && args.includes('mpegts')) {
  const rec = process.env.FAKE_FFMPEG_REC ?? 'ok';
  if (rec === 'fail') {
    process.stderr.write('[in#0 @ 0x1] Error opening input: Server returned 403 Forbidden (access denied)\nError opening input file http://x/live?token=SECRET.\nError opening input files: Server returned 403 Forbidden (access denied)\n');
    process.exit(1);
  }
  if (rec === 'empty') {
    fs.writeFileSync(out, ''); // ffmpeg created the file but got no data
    process.exit(0);
  }
  process.stdout.write('out_time_us=1000000\ntotal_size=500\nprogress=continue\n');
  fs.writeFileSync(out, `TS:${args[args.indexOf('-t') + 1]}`);
  if (rec === 'hang') setInterval(() => {}, 1000);
  else setTimeout(() => process.stdout.write('progress=end\n', () => process.exit(0)), 30);
} else
// Captions (output pipe:1, s16le): writes FAKE_FFMPEG_PCM_SECONDS (default 25) of 16 kHz mono sound (a square wave;
// FAKE_FFMPEG_PCM=silence: digital silence; =bit: sound for 1 s, quiet for 2 s, then sound), then exits.
// mode fail → error + exit 1; slow → writes the first second, then waits to be killed.
if (out === 'pipe:1' && args.includes('s16le')) {
  if (mode === 'fail') {
    process.stderr.write('Input/output error\nCould not open input\n');
    process.exit(1);
  }
  if (mode === 'silent-fail') process.exit(1);
  const total = Math.round(Number(process.env.FAKE_FFMPEG_PCM_SECONDS ?? 25) * 16000 * 2);
  const kind = process.env.FAKE_FFMPEG_PCM;
  /** n bytes starting `at` bytes into the output. */
  const pcm = (n, at) => {
    const b = Buffer.alloc(n);
    for (let i = 0; i + 1 < n; i += 2) {
      const sample = (at + i) / 2;
      const quiet = kind === 'silence' || (kind === 'bit' && sample >= 16000 && sample < 48000);
      if (!quiet) b.writeInt16LE(sample % 40 < 20 ? 3000 : -3000, i);
    }
    return b;
  };
  if (mode === 'slow') {
    process.stdout.write(Buffer.alloc(32000));
    setInterval(() => {}, 1000);
  } else {
    let left = total;
    const pump = () => {
      while (left > 0) {
        const n = Math.min(left, 64000);
        left -= n;
        if (!process.stdout.write(pcm(n, total - left - n))) return process.stdout.once('drain', pump);
      }
      process.stdout.end(() => process.exit(0));
    };
    pump();
  }
} else {

const dir = path.dirname(out);
// FAKE_FFMPEG_FAIL_ONCE=<file>: the first run (file absent) fails like a provider timeout, later runs behave normally.
if (process.env.FAKE_FFMPEG_FAIL_ONCE && !fs.existsSync(process.env.FAKE_FFMPEG_FAIL_ONCE)) {
  fs.writeFileSync(process.env.FAKE_FFMPEG_FAIL_ONCE, '1');
  process.stderr.write('[in#0 @ 0x1] Error opening input: Operation timed out\nError opening input file http://203.0.113.9:9214/abc/index.m3u8?filter=tracks:v1a2&token=SECRET.\nError opening input files: Operation timed out\n');
  process.exit(1);
}
if (mode === 'fail') {
  process.stderr.write('Input/output error\nServer returned 404 Not Found\n');
  process.exit(1);
}
if (mode === 'silent-fail') process.exit(1);
if (mode === 'crash') process.kill(process.pid, 'SIGKILL');
if (mode === 'empty') fs.writeFileSync(out, '#EXTM3U\n#EXT-X-TARGETDURATION:4\n');
if (mode === 'ok' && out.endsWith('.mp4')) {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  if (!process.env.FAKE_FFMPEG_NODURATION) process.stderr.write('Input #0, hls\n  Duration: 00:01:40.00, start: 0.000000\n');
  process.stderr.write('Output #0, mp4\n');
  process.stdout.write('out_time_us=50000000\ntotal_size=1234\nprogr');
  await wait(60);
  process.stdout.write('ess=continue\n');
  // FAKE_FFMPEG_PAUSE=<file>: hold here (mid-download) while that file exists.
  while (process.env.FAKE_FFMPEG_PAUSE && fs.existsSync(process.env.FAKE_FFMPEG_PAUSE)) await wait(20);
  await wait(60);
  process.stdout.write('out_time_us=90000000\nprogress=continue\n');
  await wait(60);
  process.stdout.write('out_time_us=90000000\nprogress=continue\n');
  await wait(60);
  fs.writeFileSync(out, 'MP4DATA-0123456789');
  process.stdout.write('progress=end\n', () => process.exit(0));
} else if (mode === 'ok') {
  // Remux: list the input like ffmpeg -loglevel info. FAKE_FFMPEG_AUDIO = comma-separated audio languages
  // (default "eng"; "-" = no language tag); FAKE_FFMPEG_AUDIO=none prints no listing at all.
  const audio = process.env.FAKE_FFMPEG_AUDIO ?? 'eng';
  if (audio !== 'none') {
    const streams = audio
      .split(',')
      .map((l, i) => `  Stream #0:${i + 1}[0x10${i + 1}]${l === '-' ? '' : `(${l})`}: Audio: ac3 (AC-3 / 0x332D4341), 48000 Hz, 5.1(side), fltp, 384 kb/s\n`)
      .join('');
    process.stderr.write(`Input #0, mpegts, from 'http://x':\n  Duration: N/A\n  Stream #0:0[0x100]: Video: h264, yuv420p, 1920x1080\n${streams}Output #0, hls, to 'index.m3u8':\n`);
  }
  fs.writeFileSync(path.join(dir, 'seg00000.ts'), 'SEGMENT0');
  fs.writeFileSync(out, '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg00000.ts\n');
}
setInterval(() => {}, 1000);
}
