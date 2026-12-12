import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import QRCode from 'qrcode';
import { config } from './config.ts';
import { sql } from './db.ts';
import { HttpError } from './http.ts';
import { describeAgent, notify, recordLoginIp } from './notify.ts';
import { generateSecret, groupSecret, otpauthUrl, verifyTotp } from './totp.ts';

const COOKIE = 'lumen_auth';
/** Proof of the password only: accepted by the authenticator-code step and nothing else. */
const PENDING_COOKIE = 'lumen_pending';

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

// ---------- Two-factor secret (table totp, one row) ----------

interface TotpRow {
  secret: string;
  enrolled: number;
  last_step: number;
}

const totpRow = () => sql.get<TotpRow>('SELECT secret, enrolled, last_step FROM totp WHERE id = 1');

/** The confirmed authenticator secret, or null before enrollment. */
function enrolledSecret(): string | null {
  const row = totpRow();
  return row?.enrolled ? row.secret : null;
}

/** The secret waiting for its first code: created once, then reused until it is confirmed or reset. */
function pendingSecret(): string {
  sql.run('INSERT INTO totp (id, secret, created_at) VALUES (1, ?, ?) ON CONFLICT(id) DO NOTHING', [generateSecret(), Date.now()]);
  return totpRow()!.secret;
}

/**
 * Forgets the authenticator (lost phone): the next login enrolls a new one. Signs out every device, since
 * session cookies and signed links are keyed on the secret. Run by `index.ts --reset-totp`.
 */
export function resetTotp(): boolean {
  return Number(sql.run('DELETE FROM totp').changes) > 0;
}

/**
 * Accepts `code` for `secret` if it matches a step newer than the last one used, and records that step (and
 * enrollment) in one statement, so a code can't be used twice, even by two requests at once.
 */
function useCode(secret: string, code: string): boolean {
  const step = verifyTotp(secret, code, Date.now());
  if (step === null) return false;
  const res = sql.run('UPDATE totp SET last_step = ?, enrolled = 1 WHERE id = 1 AND secret = ? AND last_step < ?', [step, secret, step]);
  return Number(res.changes) === 1;
}

/**
 * Key for session cookies and signed links: the password plus the enrolled secret. Knowing the password alone
 * isn't enough to make one, changing either signs everyone out, and there is none before enrollment.
 */
function authKey(): string | null {
  const secret = enrolledSecret();
  return secret && crypto.createHmac('sha256', config.appPassword).update(`lumen-key:${secret}`).digest('base64url');
}

const sessionToken = (key: string) => crypto.createHmac('sha256', key).update('lumen-session').digest('base64url');

const fileSig = (key: string, id: string, exp: number) => crypto.createHmac('sha256', key).update(`file:${id}:${exp}`).digest('base64url');

/**
 * A link to a download's MP4 that works without the login cookie for FILE_LINK_SECONDS.
 * AirPlay receivers (Apple TV) fetch the video themselves and don't have the cookie.
 */
export function signedFileUrl(id: string, now = Date.now()): string {
  const base = `/api/downloads/${encodeURIComponent(id)}/file`;
  const key = config.appPassword ? authKey() : null;
  if (!key) return base;
  const exp = Math.floor(now / 1000) + FILE_LINK_SECONDS;
  return `${base}?exp=${exp}&sig=${fileSig(key, id, exp)}`;
}

/** A signed download link (the route's decoded :id, plus exp and sig from the query) that hasn't expired. */
function validFileLink(req: FastifyRequest): boolean {
  if (req.routeOptions.url !== '/api/downloads/:id/file') return false;
  const { exp: e, sig } = req.query as { exp?: string; sig?: string };
  const exp = Number(e);
  if (!(exp > Date.now() / 1000)) return false;
  const key = authKey();
  return key !== null && safeEqual(String(sig ?? ''), fileSig(key, (req.params as { id: string }).id, exp));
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

/** Returns true when this failure is the one that starts a lockout (once per address per window). */
function loginFailed(ip: string, now = Date.now()): boolean {
  const f = fails.get(ip);
  if (!f || now - f.first >= loginLimits.windowMs) fails.set(ip, { n: 1, first: now });
  else f.n++;
  if (fails.size > 1000) for (const [k, v] of fails) if (now - v.first >= loginLimits.windowMs) fails.delete(k);
  return fails.get(ip)!.n === loginLimits.maxFails;
}

const lockoutBody = (ip: string) =>
  `${ip} had ${loginLimits.maxFails} wrong passwords or codes. Locked for up to ${Math.round(loginLimits.windowMs / 60_000)} min.`;

/** Test hook. */
export function resetLoginLimits() {
  fails.clear();
  pending.clear();
}

// ---------- Pending logins (password right, code still to come) ----------

/** How long the authenticator-code step waits after the password. */
export const PENDING_MS = 5 * 60_000;
/** Wrong codes one pending login may try before the password is needed again. */
export const PENDING_TRIES = 5;
/** Random token → expiry and wrong codes so far. In memory: a restart just asks for the password again. */
const pending = new Map<string, { exp: number; tries: number }>();

function newPending(now = Date.now()): string {
  for (const [k, v] of pending) if (v.exp <= now) pending.delete(k);
  const token = crypto.randomBytes(32).toString('base64url');
  pending.set(token, { exp: now + PENDING_MS, tries: 0 });
  return token;
}

/** The request's pending login, if it is still valid. */
function pendingOf(req: FastifyRequest): { token: string; exp: number; tries: number } | null {
  const token = readCookie(req.headers.cookie, PENDING_COOKIE) ?? '';
  const p = pending.get(token);
  if (!p) return null;
  if (p.exp <= Date.now()) {
    pending.delete(token);
    return null;
  }
  return { token, ...p };
}

// Secure on HTTPS. `req.protocol` follows X-Forwarded-Proto only from a TRUST_PROXY address, so a client can't fake it.
const secureOf = (req: FastifyRequest) => (req.protocol === 'https' ? '; Secure' : '');

const clearCookies = (reply: FastifyReply) =>
  reply.header('set-cookie', [
    `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
    `${PENDING_COOKIE}=; Path=/api/auth; HttpOnly; SameSite=Strict; Max-Age=0`,
  ]);

/**
 * Optional login (APP_PASSWORD): password, then a code from an authenticator app (TOTP). Needed if the server is
 * reachable outside your home network. Without APP_PASSWORD there is no login and no second step.
 */
export function registerAuth(app: FastifyInstance) {
  const enabled = Boolean(config.appPassword);
  const isAuthed = (cookieHeader: string | undefined) => {
    if (!enabled) return true;
    const key = authKey();
    return key !== null && safeEqual(readCookie(cookieHeader, COOKIE) ?? '', sessionToken(key));
  };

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

  /** Refuses locked-out addresses (wrong passwords and wrong codes count together). */
  const checkLimit = (req: FastifyRequest, what: string) => {
    const wait = loginBlocked(req.ip);
    if (wait) throw new HttpError(429, `Too many wrong ${what}. Try again in ${Math.ceil(wait / 60_000)} min.`);
  };

  // pending: which second step this browser is on ('enroll' before an authenticator is set up), or null.
  app.get('/api/auth', async (req) => {
    const ok = isAuthed(req.headers.cookie);
    const step = !ok && pendingOf(req) ? (enrolledSecret() ? 'totp' : 'enroll') : null;
    return { required: enabled, ok, pending: step };
  });

  app.post('/api/auth/login', async (req, reply) => {
    const { password } = (req.body ?? {}) as { password?: string };
    if (!enabled) return { ok: true };
    checkLimit(req, 'passwords');
    if (!safeEqual(String(password ?? ''), config.appPassword)) {
      if (loginFailed(req.ip)) void notify('Lumen TV: login locked for ' + req.ip, lockoutBody(req.ip), req.log, 'warning');
      throw new HttpError(401, 'Wrong password');
    }
    // The password alone grants nothing but the code step, and doesn't clear the failure count: otherwise
    // someone with the password could guess codes forever.
    const token = newPending();
    reply.header('set-cookie', `${PENDING_COOKIE}=${token}; Path=/api/auth; HttpOnly; SameSite=Strict; Max-Age=${PENDING_MS / 1000}${secureOf(req)}`);
    return { ok: false, next: enrolledSecret() ? 'totp' : 'enroll' };
  });

  /** The pending login of this request, or 401. */
  const requirePending = (req: FastifyRequest) => {
    if (!enabled) throw new HttpError(404, 'Login is off');
    const p = pendingOf(req);
    if (!p) throw new HttpError(401, 'Sign-in expired. Enter your password again.');
    return p;
  };

  // First login only: the authenticator secret to scan. Never shown again once a code has confirmed it.
  app.get('/api/auth/enroll', async (req, reply) => {
    requirePending(req);
    if (enrolledSecret()) throw new HttpError(409, 'An authenticator is already set up');
    const secret = pendingSecret();
    const url = otpauthUrl(secret, req.hostname); // the account name the app shows, e.g. "Lumen TV (tv.example.com)"
    const svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    reply.header('cache-control', 'no-store');
    return { secret, grouped: groupSecret(secret), otpauthUrl: url, qr: `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}` };
  });

  // The code step: confirms enrollment the first time, then checks the enrolled authenticator.
  app.post('/api/auth/totp', async (req, reply) => {
    const p = requirePending(req);
    checkLimit(req, 'codes');
    const code = String((req.body as { code?: unknown } | undefined)?.code ?? '').replace(/\s/g, '');
    const row = totpRow();
    if (!row || !useCode(row.secret, code)) {
      if (loginFailed(req.ip)) void notify('Lumen TV: login locked for ' + req.ip, lockoutBody(req.ip), req.log, 'warning');
      if (p.tries + 1 >= PENDING_TRIES) pending.delete(p.token);
      else pending.set(p.token, { exp: p.exp, tries: p.tries + 1 });
      throw new HttpError(401, 'Wrong code');
    }
    pending.delete(p.token);
    fails.delete(req.ip);
    // A first sign-in from an address never seen before: push an alert (not awaited, never fails the login).
    if (recordLoginIp(req.ip)) {
      const ua = describeAgent(req.headers['user-agent']);
      void notify('Lumen TV: new sign-in', `IP ${req.ip}\n${ua}\n${new Date().toISOString()}`, req.log);
    }
    reply.header('set-cookie', [
      `${COOKIE}=${sessionToken(authKey()!)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${secureOf(req)}`,
      `${PENDING_COOKIE}=; Path=/api/auth; HttpOnly; SameSite=Strict; Max-Age=0`,
    ]);
    return { ok: true };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const p = pendingOf(req);
    if (p) pending.delete(p.token);
    clearCookies(reply);
    return { ok: true };
  });
}
