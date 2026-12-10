// Shared helpers for web tests: fetch router, providers, fixtures.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { vi } from 'vitest';
import { PlayerProvider } from '../src/components/PlayerOverlay';
import { PortalProvider } from '../src/state';
import type { Channel, Download, Portal } from '../src/types';

export interface ApiCall {
  method: string;
  path: string;
  url: URL;
  body: any;
}

/** A route value: plain data (200 JSON), reply(status, body), or a function of the call. */
export type Route_ = unknown | ((call: ApiCall) => unknown);

export class Reply {
  status: number;
  body: unknown;
  constructor(status: number, body: unknown) {
    this.status = status;
    this.body = body;
  }
}
export const reply = (status: number, body: unknown) => new Reply(status, body);

/**
 * Stubs global fetch. Keys are "METHOD /path" (path without query). Unmatched calls get 404.
 * Returns the list of calls made, for assertions.
 */
export function mockApi(routes: Record<string, Route_>) {
  const calls: ApiCall[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const call = { method, path: url.pathname, url, body };
    calls.push(call);
    const key = `${method} ${url.pathname}`;
    if (!(key in routes)) return json(404, { error: `no mock for ${key}` });
    let value = routes[key];
    if (typeof value === 'function') value = await (value as (c: ApiCall) => unknown)(call);
    if (value instanceof Response) return value;
    if (value instanceof Reply) return json(value.status, value.body);
    return json(200, value);
  });
  vi.stubGlobal('fetch', fetchMock);
  return calls;
}

export function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body ?? null), { status, headers: { 'content-type': 'application/json' } });
}

export function newQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
}

/** Render inside QueryClient + MemoryRouter + PortalProvider + PlayerProvider. */
export function renderWithProviders(
  ui: ReactNode,
  { route = '/', path = '*', client = newQueryClient() }: { route?: string; path?: string; client?: QueryClient } = {},
) {
  const result = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[route]}>
        <PortalProvider>
          <PlayerProvider>
            <Routes>
              <Route path={path} element={ui} />
              <Route path="*" element={<div data-testid="other-route" />} />
            </Routes>
          </PlayerProvider>
        </PortalProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...result, client };
}

export function setMatchMedia(matches: (q: string) => boolean) {
  const listeners = new Set<() => void>();
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() {
      return matches(query);
    },
    media: query,
    addEventListener: (_: string, l: () => void) => listeners.add(l),
    removeEventListener: (_: string, l: () => void) => listeners.delete(l),
  }));
  return { fire: () => listeners.forEach((l) => l()) };
}

export const idleSync = { running: false, stage: 'done', progress: null, error: null, startedAt: null, finishedAt: null };

export function makePortal(over: Partial<Portal> = {}): Portal {
  return {
    id: 1,
    name: 'Mock',
    url: 'http://p.example/c/',
    mac: '00:1A:79:AA:BB:CC',
    serial: null,
    device_id: null,
    device_id2: null,
    signature: null,
    login: null,
    timezone: null,
    api_url: null,
    stb_model: null,
    detected_model: null,
    expiry: '2027-01-31',
    last_sync_at: Math.floor(Date.now() / 1000) - 120,
    last_epg_at: Math.floor(Date.now() / 1000) - 120,
    has_password: false,
    sync: { ...idleSync },
    ...over,
  };
}

export function makeChannel(i: number, over: Partial<Channel> = {}): Channel {
  const now = Math.floor(Date.now() / 1000);
  return {
    id: String(100 + i),
    number: i + 1,
    name: `Channel ${i + 1}`,
    logo: null,
    genre_id: '1',
    archive: 0,
    archive_hours: null,
    now_title: `Show on ${i + 1}`,
    now_start: now - 600,
    now_stop: now + 600,
    ...over,
  };
}

export function makeDownload(over: Partial<Download> = {}): Download {
  return {
    id: 'd1',
    portalId: 1,
    kind: 'vod',
    itemId: 'm1',
    title: 'Movie 1',
    subtitle: null,
    poster: null,
    data: null,
    request: { kind: 'vod', id: 'm1' },
    status: 'ready',
    progress: 1,
    bytes: 1_500_000_000,
    duration: 5400,
    error: null,
    createdAt: 1,
    ...over,
  };
}
