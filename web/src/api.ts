export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Init = Omit<RequestInit, 'body'> & { json?: unknown };

export async function api<T = unknown>(path: string, init: Init = {}): Promise<T> {
  const { json, headers, ...rest } = init;
  const res = await fetch(path, {
    ...rest,
    credentials: 'same-origin',
    headers: { ...(json !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: json !== undefined ? JSON.stringify(json) : undefined,
  });
  if (res.status === 401 && !path.startsWith('/api/auth')) window.dispatchEvent(new Event('lumen:unauthorized'));
  const isJson = res.headers.get('content-type')?.includes('json');
  const data = await (isJson ? res.json() : res.text());
  if (!res.ok) throw new ApiError(res.status, (isJson && (data?.error || data?.message)) || res.statusText || 'Request failed');
  return data as T;
}

/** http images can't load on an https page — route them through the server. */
export function img(url: string | null | undefined): string | undefined {
  if (!url) return undefined;
  if (location.protocol === 'https:' && url.startsWith('http:')) return `/api/img?u=${encodeURIComponent(url)}`;
  return url;
}

export function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}
