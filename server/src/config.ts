import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../..');

export const config = {
  port: Number(process.env.PORT ?? 8787),
  host: process.env.HOST ?? '0.0.0.0',
  dataDir: path.resolve(process.env.DATA_DIR ?? path.join(root, 'data')),
  webDist: path.resolve(process.env.WEB_DIST ?? path.join(root, 'web/dist')),
  /** When set, the app requires this password (cookie session) for all API and stream routes. */
  appPassword: process.env.APP_PASSWORD ?? '',
  ffmpegPath: process.env.FFMPEG_PATH ?? 'ffmpeg',
};
