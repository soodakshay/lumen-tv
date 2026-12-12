// Process entry point: listen, background jobs, signal handling. All logic lives in app.ts and friends.
// Excluded from unit-test coverage (it only wires the process); exercised by `npm start` / Docker.
import { buildApp } from './app.ts';
import { resetTotp } from './auth.ts';
import { stopAllCaptions } from './captions.ts';
import { initCleanup, stopCleanup } from './cleanup.ts';
import { config } from './config.ts';
import { initDownloads, stopDownloads } from './downloads.ts';
import { initRecordings, stopRecordings } from './recordings.ts';
import { initFollows, stopFollows } from './follows.ts';
import { hasFfmpeg, stopAllSessions } from './stream.ts';
import { startScheduler } from './sync.ts';

// Lost phone: `node src/index.ts --reset-totp` forgets the authenticator (and signs everyone out), then exits.
if (process.argv.includes('--reset-totp')) {
  console.log(resetTotp() ? 'Authenticator removed. The next login sets up a new one.' : 'No authenticator was set up.');
  process.exit(0);
}

const app = await buildApp();

const shutdown = () => {
  stopAllSessions();
  stopAllCaptions();
  stopRecordings();
  stopDownloads();
  stopFollows();
  stopCleanup();
  app.close().finally(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await app.listen({ port: config.port, host: config.host });
app.log.info(`data: ${config.dataDir}`);
if (!(await hasFfmpeg())) {
  app.log.warn('ffmpeg not found — MPEG-TS live streams will not play on iPhone/Safari. Install ffmpeg or use Docker.');
}
if (!config.appPassword) app.log.warn('APP_PASSWORD not set — anyone who can reach this server can use it.');
startScheduler();
initDownloads();
initRecordings();
initCleanup();
initFollows();
