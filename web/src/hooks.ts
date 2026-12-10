import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from './api';
import type { Favorite, HistoryEntry } from './types';

function read<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : (JSON.parse(v) as T);
  } catch {
    return fallback;
  }
}

export function useLocalStorage<T>(key: string, initial: T): [T, (v: T) => void] {
  const [state, setState] = useState<{ key: string; value: T }>(() => ({ key, value: read(key, initial) }));
  const value = state.key === key ? state.value : read(key, initial);
  const set = useCallback(
    (v: T) => {
      setState({ key, value: v });
      localStorage.setItem(key, JSON.stringify(v));
    },
    [key],
  );
  return [value, set];
}

/** Current unix time in seconds, refreshed on an interval. */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const on = () => setMatches(m.matches);
    m.addEventListener('change', on);
    on();
    return () => m.removeEventListener('change', on);
  }, [query]);
  return matches;
}

export function useDebounced<T>(value: T, ms = 300): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export function useFavorites(pid: number, kind: 'live' | 'vod' | 'series') {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['favs', pid, kind],
    queryFn: () => api<Favorite[]>(`/api/p/${pid}/favorites?kind=${kind}`),
  });
  const ids = useMemo(() => new Set((q.data ?? []).map((f) => f.id)), [q.data]);
  const toggle = useCallback(
    async (item: { id: string; name: string; poster?: string | null; data?: unknown }) => {
      if (ids.has(item.id)) {
        await api(`/api/p/${pid}/favorites/${kind}/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
      } else {
        await api(`/api/p/${pid}/favorites`, {
          method: 'PUT',
          json: { kind, itemId: item.id, title: item.name, poster: item.poster ?? null, data: item.data ?? null },
        });
      }
      qc.invalidateQueries({ queryKey: ['favs', pid, kind] });
      if (kind === 'live') qc.invalidateQueries({ queryKey: ['channels', pid, 'fav'] });
    },
    [ids, pid, kind, qc],
  );
  return { list: q.data ?? [], ids, toggle };
}

export function useHistory(pid: number, kind: 'vod' | 'episode' | 'live', prefix?: string) {
  return useQuery({
    queryKey: ['history', pid, kind, prefix ?? ''],
    queryFn: () =>
      api<HistoryEntry[]>(`/api/p/${pid}/history?kind=${kind}${prefix ? `&prefix=${encodeURIComponent(prefix)}` : ''}`),
    enabled: pid > 0,
  });
}

export const fmtTime = (ts: number) => new Date(ts * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export function fmtDuration(sec: number): string {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
