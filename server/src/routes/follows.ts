import type { FastifyInstance } from 'fastify';
import { checkFollows, followShow, listFollows, unfollowShow } from '../follows.ts';
import { HttpError, intParam } from '../http.ts';

export async function followRoutes(app: FastifyInstance) {
  app.get('/api/follows', async () => listFollows());

  app.post('/api/p/:pid/follows', async (req) => followShow(intParam((req.params as any).pid, 'portal'), (req.body ?? {}) as any));

  app.delete('/api/p/:pid/follows/:kind/:seriesId', async (req) => {
    const { pid, kind, seriesId } = req.params as { pid: string; kind: string; seriesId: string };
    if (!unfollowShow(intParam(pid, 'portal'), kind, seriesId)) throw new HttpError(404, 'Not following this show');
    return { ok: true };
  });

  /** Checks every followed show now. */
  app.post('/api/follows/check', async () => ({ queued: await checkFollows() }));
}
