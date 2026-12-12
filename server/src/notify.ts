import { config } from './config.ts';
import { sql } from './db.ts';

/** How long to wait for the push service before giving up (ms). */
export const notifyLimits = { timeoutMs: 3000 };

/** The part of a Fastify/pino logger that notify() needs. */
export interface WarnLog {
  warn: (obj: unknown, msg?: string) => void;
}

/**
 * Sends a push through ntfy (NTFY_URL, a full topic URL). Does nothing when NTFY_URL is empty. Never throws and
 * never waits for long: callers don't await it, so an ntfy outage can't slow or fail a login. Titles and bodies
 * must not contain secrets (the topic URL itself is the only access control of the topic).
 */
export async function notify(title: string, body: string, log?: WarnLog, tags = 'lock'): Promise<boolean> {
  const url = config.ntfyUrl;
  if (!url) return false;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Title: title, Tags: tags },
      body,
      signal: AbortSignal.timeout(notifyLimits.timeoutMs),
    });
    if (!res.ok) throw new Error(`ntfy answered ${res.status}`);
    return true;
  } catch (err) {
    // The topic URL is the secret: scrub it from whatever the error says.
    log?.warn({ err: String(err instanceof Error ? err.message : err).split(url).join('<ntfy>') }, 'ntfy push failed');
    return false;
  }
}

/** A short "Browser on OS" label from a User-Agent, never more than 60 characters. */
export function describeAgent(ua: string | undefined): string {
  const s = ua ?? '';
  const os = /iPhone|iPad/.test(s) ? 'iOS' : /Android/.test(s) ? 'Android' : /Mac OS X|Macintosh/.test(s) ? 'macOS' : /Windows/.test(s) ? 'Windows' : /Linux/.test(s) ? 'Linux' : 'unknown OS';
  const browser = /Edg\//.test(s) ? 'Edge' : /Firefox\//.test(s) ? 'Firefox' : /Chrome\/|CriOS\//.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : 'unknown browser';
  return `${browser} on ${os}`;
}

/**
 * Records a successful sign-in from `ip`. Returns true the first time this address is seen (the caller alerts),
 * false for a known one (only last_seen moves).
 */
export function recordLoginIp(ip: string, now = Date.now()): boolean {
  const known = sql.get('SELECT 1 FROM login_ips WHERE ip = ?', [ip]) !== undefined;
  sql.run('INSERT INTO login_ips (ip, first_seen, last_seen) VALUES (?, ?, ?) ON CONFLICT(ip) DO UPDATE SET last_seen = excluded.last_seen', [ip, now, now]);
  return !known;
}
