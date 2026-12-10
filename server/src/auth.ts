import crypto from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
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

/** How long a signed download link works. */
export const FILE_LINK_SECONDS = 12 * 3600;

const fileSig = (id: string, exp: number) => crypto.createHmac('sha256', config.appPassword).update(`file:${id}:${exp}`).digest('base64url');

/**
 * A link to a download's MP4 that works without the login cookie for FILE_LINK_SECONDS.
 * AirPlay receivers (Apple TV) fetch the video themselves and don't have the cookie.
 */
export function signedFileUrl(id: string, now = Date.now()): string {
  const base = `/api/downloads/${encodeURIComponent(id)}/file`;
  if (!config.appPassword) return base;
  const exp = Math.floor(now / 1000) + FILE_LINK_SECONDS;
  return `${base}?exp=${exp}&sig=${fileSig(id, exp)}`;
}

/** A signed download link (the route's decoded :id, plus exp and sig from the query) that hasn't expired. */
function validFileLink(req: FastifyRequest): boolean {
  if (req.routeOptions.url !== '/api/downloads/:id/file') return false;
  const { exp: e, sig } = req.query as { exp?: string; sig?: string };
  const exp = Number(e);
  return exp > Date.now() / 1000 && safeEqual(String(sig ?? ''), fileSig((req.params as { id: string }).id, exp));
}

/**
 * The path the router matched. Checks must use this, not the raw URL: the router decodes percent-escapes
 * (`/%61pi/portals` is `/api/portals`). Unmatched requests use the decoded path.
 */
function routePath(req: FastifyRequest): string {
  if (req.routeOptions.url) return req.routeOptions.url;
  // The router has already refused malformed escapes (400); if decoding ever threw, the request fails closed.
  return decodeURIComponent(req.url.split('?')[0]);
}

/** Wrong passwords per client address: after LOGIN_MAX_FAILS within LOGIN_WINDOW_MS, logins are refused for the rest of it. */
export const loginLimits = { maxFails: 10, windowMs: 15 * 60_000 };
const fails = new Map<string, { n: number; first: number }>();

function loginBlocked(ip: string, now = Date.now()): number {
  const f = fails.get(ip);
  if (!f || now - f.first >= loginLimits.windowMs) return 0;
  return f.n >= loginLimits.maxFails ? f.first + loginLimits.windowMs - now : 0;
}

function loginFailed(ip: string, now = Date.now()) {
  const f = fails.get(ip);
  if (!f || now - f.first >= loginLimits.windowMs) fails.set(ip, { n: 1, first: now });
  else f.n++;
  if (fails.size > 1000) for (const [k, v] of fails) if (now - v.first >= loginLimits.windowMs) fails.delete(k);
}

/** Test hook. */
export function resetLoginLimits() {
  fails.clear();
}

/** Optional single-password gate (APP_PASSWORD). Needed if the server is reachable outside your home network. */
export function registerAuth(app: FastifyInstance) {
  const enabled = Boolean(config.appPassword);
  const token = crypto.createHmac('sha256', config.appPassword).update('lumen-session').digest('base64url');
  const isAuthed = (cookieHeader: string | undefined) => !enabled || safeEqual(readCookie(cookieHeader, COOKIE) ?? '', token);

  app.addHook('onRequest', async (req) => {
    if (!enabled) return;
    const path = routePath(req);
    if (!path.startsWith('/api/') && !path.startsWith('/stream/')) return; // the web app's files
    if (path === '/api/auth' || path.startsWith('/api/auth/')) return;
    // Stream URLs carry a random, short-lived session id (unknown ids get 410), so they work without the
    // cookie: AirPlay receivers fetch them directly. Starting a stream still needs the login.
    if (path.startsWith('/stream/')) return;
    if (validFileLink(req)) return;
    if (!isAuthed(req.headers.cookie)) throw new HttpError(401, 'Login required');
  });

  app.get('/api/auth', async (req) => ({ required: enabled, ok: isAuthed(req.headers.cookie) }));

  app.post('/api/auth/login', async (req, reply) => {
    const { password } = (req.body ?? {}) as { password?: string };
    if (!enabled) return { ok: true };
    const wait = loginBlocked(req.ip);
    if (wait) throw new HttpError(429, `Too many wrong passwords. Try again in ${Math.ceil(wait / 60_000)} min.`);
    if (!safeEqual(String(password ?? ''), config.appPassword)) {
      loginFailed(req.ip);
      throw new HttpError(401, 'Wrong password');
    }
    fails.delete(req.ip);
    // Secure on HTTPS (directly, or behind a proxy such as Tailscale Serve that says so).
    const secure = req.protocol === 'https' || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    reply.header('set-cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${secure}`);
    return { ok: true };
  });

  app.post('/api/auth/logout', async (_req, reply) => {
    reply.header('set-cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    return { ok: true };
  });
}
