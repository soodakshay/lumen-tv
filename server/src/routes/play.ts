import type { FastifyInstance } from 'fastify';
import { resolveUpstream, type PlayBody } from '../resolve.ts';
import { getSetting } from '../db.ts';
import { HttpError, intParam } from '../http.ts';
import { createSession, handleStream, sessionTracks } from '../stream.ts';

export async function playRoutes(app: FastifyInstance) {
  app.post('/api/p/:pid/play', async (req) => {
    const pid = intParam((req.params as any).pid, 'portal');
    const body = req.body as PlayBody & { audio?: unknown };
    const audio = body?.audio;
    if (audio !== undefined && !(Number.isInteger(audio) && (audio as number) >= 0)) throw new HttpError(400, 'audio must be a track number');
    const { upstream, headers, live, start } = await resolveUpstream(pid, body);
    req.log.info({ pid, kind: body.kind }, 'play');
    const language = getSetting('audioLanguage', '') || undefined;
    return createSession({ portalId: pid, upstream, headers, live, start, audio: audio as number | undefined, language });
  });

  app.get('/api/streams/:sid/tracks', async (req) => sessionTracks((req.params as { sid: string }).sid));

  app.get('/stream/:sid/:file', handleStream);
}
