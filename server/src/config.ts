import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../..');

/**
 * TRUST_PROXY: comma-separated addresses or CIDR ranges of the reverse proxies whose X-Forwarded-* headers are
 * believed (e.g. `10.0.2.2,172.16.0.0/12`). Empty means no proxy is trusted. Only addresses are meant here:
 * `true` is refused by Fastify at startup, so a typo can't trust every sender. Never use a broad range such as 0.0.0.0/0.
 */
export function parseTrustProxy(raw: string | undefined): string[] | false {
  const list = (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return list.length ? list : false;
}

export const config = {
  port: Number(process.env.PORT ?? 8787),
  host: process.env.HOST ?? '0.0.0.0',
  dataDir: path.resolve(process.env.DATA_DIR ?? path.join(root, 'data')),
  webDist: path.resolve(process.env.WEB_DIST ?? path.join(root, 'web/dist')),
  /** When set, the app requires this password (cookie session) for all API and stream routes. */
  appPassword: process.env.APP_PASSWORD ?? '',
  /** Proxies trusted for X-Forwarded-For/-Proto/-Host (see parseTrustProxy). Off by default. */
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
  /** ntfy topic URL (https://ntfy.sh/<topic>) for sign-in alerts. Empty: no alerts. Treat it as a secret. */
  ntfyUrl: (process.env.NTFY_URL ?? '').trim(),
  ffmpegPath: process.env.FFMPEG_PATH ?? 'ffmpeg',
  /** Downloads never use the last this-many GB of the data disk (default 5). */
  /** whisper.cpp for live captions (installed in the Docker image). */
  whisperPath: process.env.WHISPER_PATH ?? 'whisper-cli',
  whisperModel: process.env.WHISPER_MODEL ?? '/opt/whisper/ggml-base.en.bin',
  /** CPU threads whisper may use (default: all but one, so streaming keeps a core). */
  whisperThreads: Number(process.env.WHISPER_THREADS) >= 1 ? Math.floor(Number(process.env.WHISPER_THREADS)) : Math.max(1, os.availableParallelism() - 1),
  downloadMinFreeGb: Number(process.env.DOWNLOAD_MIN_FREE_GB) >= 0 ? Number(process.env.DOWNLOAD_MIN_FREE_GB) : 5,
};
