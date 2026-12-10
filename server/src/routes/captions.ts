import type { FastifyInstance } from 'fastify';
import { captionsAvailable, captionsFor, startCaptions, stopCaptions } from '../captions.ts';
import { HttpError } from '../http.ts';

export async function captionRoutes(app: FastifyInstance) {
  app.get('/api/captions', async () => ({ available: captionsAvailable() }));

  app.post('/api/captions', async (req) => startCaptions((req.body ?? {}) as any));

  app.get('/api/captions/:id', async (req) => {
    const r = captionsFor((req.params as any).id, Number((req.query as { after?: string }).after) || 0);
    if (!r) throw new HttpError(404, 'Captions stopped');
    return r;
  });

  app.delete('/api/captions/:id', async (req) => {
    if (!stopCaptions((req.params as any).id)) throw new HttpError(404, 'Captions stopped');
    return { ok: true };
  });
}
