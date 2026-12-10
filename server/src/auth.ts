import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { config } from './config.ts';
import { HttpError } from './http.ts';

const COOKIE = 'lumen_auth';

function readCookie(header: string | undefined, name: string): string | null {
  for (const part of (header ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

const safeEqual = (a: string, b: string) => {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
};

/** Optional single-password gate (APP_PASSWORD). Needed if the server is reachable outside your home network. */
export function registerAuth(app: FastifyInstance) {
  const enabled = Boolean(config.appPassword);
  const token = crypto.createHmac('sha256', config.appPassword).update('lumen-session').digest('base64url');
  const isAuthed = (cookieHeader: string | undefined) => !enabled || safeEqual(readCookie(cookieHeader, COOKIE) ?? '', token);

  app.addHook('onRequest', async (req) => {
    if (!enabled) return;
    const url = req.url;
    if (!url.startsWith('/api/') && !url.startsWith('/stream/')) return;
    if (url.startsWith('/api/auth')) return;
    if (!isAuthed(req.headers.cookie)) throw new HttpError(401, 'Login required');
  });

  app.get('/api/auth', async (req) => ({ required: enabled, ok: isAuthed(req.headers.cookie) }));

  app.post('/api/auth/login', async (req, reply) => {
    const { password } = (req.body ?? {}) as { password?: string };
    if (!enabled) return { ok: true };
    if (!safeEqual(String(password ?? ''), config.appPassword)) throw new HttpError(401, 'Wrong password');
    reply.header('set-cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`);
    return { ok: true };
  });

  app.post('/api/auth/logout', async (_req, reply) => {
    reply.header('set-cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    return { ok: true };
  });
}
