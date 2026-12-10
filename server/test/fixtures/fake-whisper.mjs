#!/usr/bin/env node
// Stand-in for whisper-cli in tests. Reads the WAV given with -f and prints one segment per 5 s of audio:
//   [00:00:00.000 --> 00:00:04.000]   Line <n> (<seconds of audio>s)
// plus a [BLANK_AUDIO] marker. FAKE_WHISPER=fail → error on stderr, exit 2; silent-fail → exit 3.
import fs from 'node:fs';

const args = process.argv.slice(2);
const mode = process.env.FAKE_WHISPER ?? 'ok';
if (process.env.FAKE_WHISPER_ARGS) fs.writeFileSync(process.env.FAKE_WHISPER_ARGS, JSON.stringify(args));
if (mode === 'fail') {
  process.stderr.write('whisper_init: loading model\nerror: failed to load model\n');
  process.exit(2);
}
if (mode === 'silent-fail') process.exit(3);
const file = args[args.indexOf('-f') + 1];
const seconds = (fs.statSync(file).size - 44) / 32000;
const t = (s) => `00:00:${String(Math.floor(s)).padStart(2, '0')}.000`;
let out = '';
for (let s = 0, n = 1; s < seconds; s += 5, n++) out += `[${t(s)} --> ${t(Math.min(s + 4, seconds))}]   Line ${n} (${seconds}s)\n`;
out += `[${t(0)} --> ${t(1)}]   [BLANK_AUDIO]\n`;
process.stdout.write(out);
if (mode === 'slow') setInterval(() => {}, 1000);
