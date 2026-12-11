export class HttpError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export const nowSec = () => Math.floor(Date.now() / 1000);

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function intParam(value: unknown, name = 'id'): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `Invalid ${name}`);
  return n;
}

/**
 * fetch() that follows redirects itself so the request headers (MAC cookie, STB user agent,
 * Bearer token) survive cross-host hops. Standard fetch drops Cookie/Authorization when a
 * redirect changes host, which makes Stalker portals reply "Authentication request".
 * Returns the response plus the final URL it came from.
 */
export async function fetchFollow(
  url: string,
  init: { headers: Record<string, string>; signal?: AbortSignal },
  maxHops = 5,
  /** Makes each hop's request (without following redirects); callers can add retries per hop. */
  fetchOne: (url: string) => Promise<Response> = (u) => fetch(u, { ...init, redirect: 'manual' }),
): Promise<{ res: Response; url: string }> {
  for (let hop = 0; ; hop++) {
    const res = await fetchOne(url);
    const loc = res.headers.get('location');
    if (res.status < 300 || res.status >= 400 || !loc || hop >= maxHops) return { res, url };
    await res.body?.cancel();
    url = new URL(loc, url).href;
  }
}
