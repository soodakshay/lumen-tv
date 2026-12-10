import fs from 'node:fs';
import { signedFileUrl } from '../auth.ts';
import { autoDeleteWatchedDays, deleteAfterSaveOffline } from '../cleanup.ts';
import type { FastifyInstance } from 'fastify';
import { addDownload, downloadFile, downloadLimits, downloadWindow, freeBytes, getDownload, listDownloads, removeDownload, retryDownload, startDownloadNow, type NewDownload } from '../downloads.ts';
import { HttpError, intParam } from '../http.ts';
import { addRecording, stopRecording, type NewRecording } from '../recordings.ts';

/** "Movie: Part 2" → a filename every OS accepts. */
export function fileName(title: string): string {
  const safe = title.replace(/[^\p{L}\p{N}._ ()-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  return `${safe || 'video'}.mp4`;
}

export async function downloadRoutes(app: FastifyInstance) {
  app.get('/api/downloads', async () => ({
    items: listDownloads(),
    freeBytes: freeBytes(),
    reserveBytes: downloadLimits.minFreeBytes,
    window: downloadWindow(),
    deleteAfterSaveOffline: deleteAfterSaveOffline(),
    autoDeleteWatchedDays: autoDeleteWatchedDays(),
  }));

  app.post('/api/p/:pid/downloads', async (req) => {
    const pid = intParam((req.params as any).pid, 'portal');
    const d = addDownload(pid, (req.body ?? {}) as NewDownload);
    req.log.info({ pid, kind: d.kind, id: d.id }, 'download queued');
    return d;
  });

  /** Records a live channel between two times (see recordings.ts). */
  app.post('/api/p/:pid/recordings', async (req) => {
    const pid = intParam((req.params as any).pid, 'portal');
    const d = addRecording(pid, (req.body ?? {}) as NewRecording);
    req.log.info({ pid, id: d.id, start: d.startAt, end: d.endAt }, 'recording scheduled');
    return d;
  });

  /** Stops a recording now and keeps what it has; cancels a scheduled one. */
  app.post('/api/downloads/:id/stop', async (req) => ({ download: stopRecording((req.params as any).id) }));

  /** Starts a queued download now, outside the download hours. */
  app.post('/api/downloads/:id/start', async (req) => {
    const d = startDownloadNow((req.params as any).id);
    if (!d) throw new HttpError(404, 'Download not found');
    return d;
  });

  app.post('/api/downloads/:id/retry', async (req) => {
    const d = retryDownload((req.params as any).id);
    if (!d) throw new HttpError(404, 'Download not found');
    return d;
  });

  app.delete('/api/downloads/:id', async (req) => {
    if (!removeDownload((req.params as any).id)) throw new HttpError(404, 'Download not found');
    return { ok: true };
  });

  /** A link to the file that works without the login cookie for a while (AirPlay). */
  app.get('/api/downloads/:id/link', async (req) => {
    const d = getDownload((req.params as any).id);
    if (d?.status !== 'ready') throw new HttpError(404, 'Download not found');
    return { url: signedFileUrl(d.id) };
  });

  /** The saved MP4, with Range support (players seek with it). `?dl=1` asks the browser to save it as a file. */
  app.get('/api/downloads/:id/file', async (req, reply) => {
    const d = getDownload((req.params as any).id);
    if (d?.status !== 'ready') throw new HttpError(404, 'Download not found');
    const file = downloadFile(d.id);
    const size = fs.statSync(file).size;
    reply.header('content-type', 'video/mp4').header('accept-ranges', 'bytes').header('cache-control', 'private, no-cache');
    if ((req.query as { dl?: string }).dl) {
      const name = fileName([d.title, d.subtitle].filter(Boolean).join(' - '));
      reply.header('content-disposition', `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    }

    // Single ranges only ("bytes=a-b", "bytes=a-", "bytes=-n"); anything else gets the whole file.
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (m && (m[1] || m[2])) {
      const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
      const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
      if (start >= size || start > end) {
        return reply.code(416).header('content-range', `bytes */${size}`).send();
      }
      return reply
        .code(206)
        .header('content-range', `bytes ${start}-${end}/${size}`)
        .header('content-length', end - start + 1)
        .send(fs.createReadStream(file, { start, end }));
    }
    return reply.header('content-length', size).send(fs.createReadStream(file));
  });
}
