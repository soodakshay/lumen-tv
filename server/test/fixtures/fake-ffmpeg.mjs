#!/usr/bin/env node
// Stand-in for ffmpeg in tests. Behaviour is chosen by FAKE_FFMPEG:
//   ok (default) — writes index.m3u8 + one segment, then stays alive until killed
//   fail        — prints an error to stderr and exits 1
//   silent-fail — exits 1 with no stderr
//   slow        — never writes a playlist (to test timeouts)
//   empty       — writes a playlist with no segments yet
// `-version` exits 0 unless FAKE_FFMPEG=no-version.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const mode = process.env.FAKE_FFMPEG ?? 'ok';
if (args[0] === '-version') process.exit(mode === 'no-version' ? 1 : 0);
if (process.env.FAKE_FFMPEG_ARGS) fs.writeFileSync(process.env.FAKE_FFMPEG_ARGS, JSON.stringify(args));

const out = args[args.length - 1];
const dir = path.dirname(out);
if (mode === 'fail') {
  process.stderr.write('Input/output error\nServer returned 404 Not Found\n');
  process.exit(1);
}
if (mode === 'silent-fail') process.exit(1);
if (mode === 'empty') fs.writeFileSync(out, '#EXTM3U\n#EXT-X-TARGETDURATION:4\n');
if (mode === 'ok') {
  fs.writeFileSync(path.join(dir, 'seg00000.ts'), 'SEGMENT0');
  fs.writeFileSync(out, '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg00000.ts\n');
}
setInterval(() => {}, 1000);
