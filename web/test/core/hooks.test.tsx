import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { fmtDuration, fmtTime, useDebounced, useFavorites, useHistory, useLocalStorage, useMediaQuery, useNow } from '../../src/hooks';
import { type ApiCall, mockApi, newQueryClient, setMatchMedia } from '../utils';

afterEach(() => vi.useRealTimers());

describe('useLocalStorage', () => {
  test('uses the initial value, persists updates, and reads stored values', () => {
    const { result, unmount } = renderHook(() => useLocalStorage('k1', 5));
    expect(result.current[0]).toBe(5);
    act(() => result.current[1](7));
    expect(result.current[0]).toBe(7);
    expect(localStorage.getItem('k1')).toBe('7');
    unmount();
    const again = renderHook(() => useLocalStorage('k1', 5));
    expect(again.result.current[0]).toBe(7);
  });

  test('falls back to the initial value when the stored JSON is corrupt', () => {
    localStorage.setItem('bad', '{nope');
    const { result } = renderHook(() => useLocalStorage('bad', 'init'));
    expect(result.current[0]).toBe('init');
  });

  test('re-reads storage when the key changes', () => {
    localStorage.setItem('b', JSON.stringify({ v: 'b' }));
    const { result, rerender } = renderHook(({ k }) => useLocalStorage<{ v: string } | null>(k, null), { initialProps: { k: 'a' } });
    expect(result.current[0]).toBeNull();
    rerender({ k: 'b' });
    expect(result.current[0]).toEqual({ v: 'b' });
    act(() => result.current[1]({ v: 'b2' }));
    expect(result.current[0]).toEqual({ v: 'b2' });
    expect(localStorage.getItem('b')).toBe('{"v":"b2"}');
  });
});

describe('useNow', () => {
  test('ticks on the default and a custom interval, and stops after unmount', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const t0 = Math.floor(Date.now() / 1000);
    const { result, unmount } = renderHook(() => useNow());
    expect(result.current).toBe(t0);
    act(() => vi.advanceTimersByTime(30_000));
    expect(result.current).toBe(t0 + 30);
    unmount();
    expect(vi.getTimerCount()).toBe(0);

    const custom = renderHook(() => useNow(1000));
    act(() => vi.advanceTimersByTime(1000));
    expect(custom.result.current).toBe(t0 + 31);
  });
});

describe('useMediaQuery', () => {
  test('tracks matchMedia changes and unsubscribes on unmount', () => {
    let wide = true;
    const mm = setMatchMedia((q) => q === '(min-width: 900px)' && wide);
    const { result, unmount } = renderHook(() => useMediaQuery('(min-width: 900px)'));
    expect(result.current).toBe(true);
    wide = false;
    act(() => mm.fire());
    expect(result.current).toBe(false);
    unmount();
    wide = true;
    mm.fire(); // listener removed: no update, no warning
  });
});

describe('useDebounced', () => {
  test('only publishes the value after it settles', () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ v, ms }) => useDebounced(v, ms), { initialProps: { v: 'a', ms: undefined as number | undefined } });
    rerender({ v: 'ab', ms: undefined });
    act(() => vi.advanceTimersByTime(200));
    expect(result.current).toBe('a');
    rerender({ v: 'abc', ms: undefined });
    act(() => vi.advanceTimersByTime(299));
    expect(result.current).toBe('a');
    act(() => vi.advanceTimersByTime(1));
    expect(result.current).toBe('abc');
    rerender({ v: 'x', ms: 50 });
    act(() => vi.advanceTimersByTime(50));
    expect(result.current).toBe('x');
  });
});

function wrap() {
  const client = newQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return { client, wrapper };
}

describe('useFavorites', () => {
  test('lists favourites, adds and removes them, and refreshes live favourite channels', async () => {
    let favs = [{ kind: 'live', id: 'a/1', name: 'A', poster: null, data: null }];
    const calls = mockApi({
      'GET /api/p/1/favorites': () => favs,
      'PUT /api/p/1/favorites': (c: ApiCall) => {
        favs = [...favs, { kind: 'live', id: c.body.itemId, name: c.body.title, poster: null, data: null }];
        return { ok: true };
      },
      'DELETE /api/p/1/favorites/live/a%2F1': () => {
        favs = favs.filter((f) => f.id !== 'a/1');
        return { ok: true };
      },
    });
    const { client, wrapper } = wrap();
    client.setQueryData(['channels', 1, 'fav'], []);
    const { result } = renderHook(() => useFavorites(1, 'live'), { wrapper });
    expect(result.current.list).toEqual([]);
    await waitFor(() => expect(result.current.ids.has('a/1')).toBe(true));
    expect(calls[0].url.search).toBe('?kind=live');

    await act(() => result.current.toggle({ id: 'b', name: 'B' }));
    expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({ kind: 'live', itemId: 'b', title: 'B', poster: null, data: null });
    expect(client.getQueryState(['channels', 1, 'fav'])?.isInvalidated).toBe(true);
    await waitFor(() => expect(result.current.ids.has('b')).toBe(true));

    await act(() => result.current.toggle({ id: 'a/1', name: 'A' }));
    expect(calls.some((c) => c.method === 'DELETE' && c.path === '/api/p/1/favorites/live/a%2F1')).toBe(true);
    await waitFor(() => expect(result.current.ids.has('a/1')).toBe(false));
  });

  test('non-live favourites send poster/data and leave channel lists alone', async () => {
    const calls = mockApi({ 'GET /api/p/2/favorites': [], 'PUT /api/p/2/favorites': { ok: true } });
    const { client, wrapper } = wrap();
    client.setQueryData(['channels', 2, 'fav'], []);
    const { result } = renderHook(() => useFavorites(2, 'vod'), { wrapper });
    await waitFor(() => expect(calls).toHaveLength(1));
    await act(() => result.current.toggle({ id: 'm1', name: 'Movie', poster: 'p.jpg', data: { y: 1 } }));
    expect(calls[1].body).toEqual({ kind: 'vod', itemId: 'm1', title: 'Movie', poster: 'p.jpg', data: { y: 1 } });
    expect(client.getQueryState(['channels', 2, 'fav'])?.isInvalidated).toBe(false);
  });
});

describe('useHistory', () => {
  test('queries by kind, with an optional encoded prefix', async () => {
    const calls = mockApi({ 'GET /api/p/1/history': [{ id: 'x' }] });
    const { wrapper } = wrap();
    const a = renderHook(() => useHistory(1, 'vod'), { wrapper });
    await waitFor(() => expect(a.result.current.data).toEqual([{ id: 'x' }]));
    const b = renderHook(() => useHistory(1, 'episode', 'series:1/'), { wrapper });
    await waitFor(() => expect(b.result.current.data).toEqual([{ id: 'x' }]));
    expect(calls.map((c) => c.url.search)).toEqual(['?kind=vod', '?kind=episode&prefix=series%3A1%2F']);
  });
});

describe('formatters', () => {
  test('fmtTime renders a local clock time', () => {
    const ts = Math.floor(new Date(2026, 0, 1, 13, 5).getTime() / 1000);
    expect(fmtTime(ts)).toBe(new Date(ts * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
  });

  test('fmtDuration renders m:ss and h:mm:ss, clamping negatives', () => {
    expect(fmtDuration(0)).toBe('0:00');
    expect(fmtDuration(-5)).toBe('0:00');
    expect(fmtDuration(65.9)).toBe('1:05');
    expect(fmtDuration(3600 + 2 * 60 + 3)).toBe('1:02:03');
  });
});
