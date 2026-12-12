import fs from 'node:fs';
import fastifyStatic from '@fastify/static';
import Fastify, { LogController, type FastifyInstance } from 'fastify';
import { registerAuth } from './auth.ts';
import { config } from './config.ts';
import './db.ts';
import { downloadRoutes } from './routes/downloads.ts';
import { captionRoutes } from './routes/captions.ts';
import { followRoutes } from './routes/follows.ts';
import { libraryRoutes } from './routes/library.ts';
import { playRoutes } from './routes/play.ts';
import { portalRoutes } from './routes/portals.ts';
import { userRoutes } from './routes/user.ts';

/** Builds the Fastify app (routes, auth, static web build). Does not listen — see index.ts. */
export async function buildApp(opts: { logger?: boolean; trustProxy?: string[] | false } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger === false ? false : { level: process.env.LOG_LEVEL ?? 'info' },
    bodyLimit: 1 << 20,
    // Client address and protocol come from X-Forwarded-* only when the sender is a listed proxy.
    trustProxy: opts.trustProxy ?? config.trustProxy,
    logController: new LogController({ disableRequestLogging: true }),
  });

  app.setErrorHandler((err: any, req, reply) => {
    const code = Number(err.statusCode) || 500;
    if (code >= 500) req.log.error(err);
    reply.code(code).send({ error: err.message || 'Server error' });
  });

  // No framing by other sites (clickjacking), no content sniffing, and no full URLs in Referer headers.
  app.addHook('onSend', async (_req, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('content-security-policy', "frame-ancestors 'none'");
    reply.header('referrer-policy', 'same-origin');
  });

  registerAuth(app);
  await app.register(portalRoutes);
  await app.register(libraryRoutes);
  await app.register(userRoutes);
  await app.register(playRoutes);
  await app.register(downloadRoutes);
  await app.register(followRoutes);
  await app.register(captionRoutes);

  if (fs.existsSync(config.webDist)) {
    await app.register(fastifyStatic, {
      root: config.webDist,
      setHeaders(reply, filePath) {
        reply.header('cache-control', filePath.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
    // SPA fallback: client-side routes get index.html; API, stream and missing asset paths get a JSON 404
    // (a stale hashed asset must 404, not return HTML with a 200).
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !/^\/(api|stream|assets)\//.test(req.url)) {
        return reply.header('cache-control', 'no-cache').sendFile('index.html');
      }
      reply.code(404).send({ error: 'Not found' });
    });
  }

  return app;
}
