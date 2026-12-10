import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';

const KEYS = ['PORT', 'HOST', 'DATA_DIR', 'WEB_DIST', 'APP_PASSWORD', 'FFMPEG_PATH'] as const;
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
    ffmpegPath: 'ffmpeg',
  });
});

test('env vars override every setting (relative paths are resolved)', async () => {
  process.env.PORT = '9000';
  process.env.HOST = '127.0.0.1';
  process.env.DATA_DIR = 'some/rel/data';
  process.env.WEB_DIST = '/abs/web';
  process.env.APP_PASSWORD = 'hunter2';
  process.env.FFMPEG_PATH = '/usr/local/bin/ffmpeg';
  const config = await loadConfig();
  expect(config).toEqual({
    port: 9000,
    host: '127.0.0.1',
    dataDir: path.resolve('some/rel/data'),
    webDist: path.resolve('/abs/web'),
    appPassword: 'hunter2',
    ffmpegPath: '/usr/local/bin/ffmpeg',
  });
});

test('config is a mutable object', async () => {
  const config = await loadConfig();
  config.appPassword = 'changed';
  expect(config.appPassword).toBe('changed');
});
