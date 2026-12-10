// Runs before each test file (each file gets its own process via pool: 'forks').
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lumen-test-'));
process.env.WEB_DIST ??= path.join(process.env.DATA_DIR, 'no-web-dist');
process.env.FFMPEG_PATH = path.resolve(import.meta.dirname, 'fixtures/fake-ffmpeg.mjs');
process.env.LOG_LEVEL = 'silent';

// Model auto-detection pauses between attempts to dodge portal rate limits; not needed in tests.
const { authTiming } = await import('../src/stalker.ts');
authTiming.modelRetryMs = 0;
authTiming.rateLimitWaitMs = 0;
