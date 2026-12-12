import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';

const KEYS = ['PORT', 'HOST', 'DATA_DIR', 'WEB_DIST', 'APP_PASSWORD', 'FFMPEG_PATH', 'DOWNLOAD_MIN_FREE_GB', 'WHISPER_PATH', 'WHISPER_MODEL', 'WHISPER_THREADS', 'TRUST_PROXY', 'NTFY_URL'] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const root = path.resolve(import.meta.dirname, '../..');

async function loadConfig() {
  vi.resetModules();
  return (await import('../src/config.ts')).config;
}

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.resetModules();
});

test('defaults when no env vars are set', async () => {
  for (const k of KEYS) delete process.env[k];
  const config = await loadConfig();
  expect(config).toEqual({
    port: 8787,
    host: '0.0.0.0',
    dataDir: path.join(root, 'data'),
    webDist: path.join(root, 'web/dist'),
    appPassword: '',
    trustProxy: false,
    ntfyUrl: '',
    ffmpegPath: 'ffmpeg',
    whisperPath: 'whisper-cli',
    whisperModel: '/opt/whisper/ggml-base.en.bin',
    whisperThreads: Math.max(1, os.availableParallelism() - 1),
    downloadMinFreeGb: 5,
  });
});

test('env vars override every setting (relative paths are resolved)', async () => {
  process.env.PORT = '9000';
  process.env.HOST = '127.0.0.1';
  process.env.DATA_DIR = 'some/rel/data';
  process.env.WEB_DIST = '/abs/web';
  process.env.APP_PASSWORD = 'hunter2';
  process.env.FFMPEG_PATH = '/usr/local/bin/ffmpeg';
  process.env.DOWNLOAD_MIN_FREE_GB = '10';
  process.env.WHISPER_PATH = '/w/cli';
  process.env.WHISPER_MODEL = '/w/m.bin';
  process.env.WHISPER_THREADS = '3.7';
  process.env.TRUST_PROXY = '10.0.2.2, 172.16.0.0/12';
  process.env.NTFY_URL = ' https://ntfy.example.com/topic ';
  const config = await loadConfig();
  expect(config).toEqual({
    port: 9000,
    host: '127.0.0.1',
    dataDir: path.resolve('some/rel/data'),
    webDist: path.resolve('/abs/web'),
    appPassword: 'hunter2',
    trustProxy: ['10.0.2.2', '172.16.0.0/12'],
    ntfyUrl: 'https://ntfy.example.com/topic',
    ffmpegPath: '/usr/local/bin/ffmpeg',
    whisperPath: '/w/cli',
    whisperModel: '/w/m.bin',
    whisperThreads: 3,
    downloadMinFreeGb: 10,
  });
});

test('an invalid download reserve falls back to 5 GB', async () => {
  for (const v of ['abc', '-1']) {
    process.env.DOWNLOAD_MIN_FREE_GB = v;
    expect((await loadConfig()).downloadMinFreeGb).toBe(5);
  }
  process.env.DOWNLOAD_MIN_FREE_GB = '0';
  expect((await loadConfig()).downloadMinFreeGb).toBe(0);
});

test('config is a mutable object', async () => {
  const config = await loadConfig();
  config.appPassword = 'changed';
  expect(config.appPassword).toBe('changed');
});

test('an invalid whisper thread count means all CPUs', async () => {
  for (const v of ['abc', '0']) {
    process.env.WHISPER_THREADS = v;
    expect((await loadConfig()).whisperThreads).toBe(Math.max(1, os.availableParallelism() - 1));
  }
});

test('TRUST_PROXY: blank or only separators trusts nobody', async () => {
  for (const v of ['', ' ', ',,']) {
    process.env.TRUST_PROXY = v;
    expect((await loadConfig()).trustProxy).toBe(false);
  }
});
