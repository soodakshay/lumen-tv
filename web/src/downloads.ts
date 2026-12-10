// Server downloads: list (polled while something is running), add, retry, delete.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { api } from './api';
import { offline } from './offline';
import type { Download, DownloadWindow, PlayRequest } from './types';

export interface NewDownload {
  request: PlayRequest;
  itemId: string;
  title: string;
  subtitle?: string | null;
  poster?: string | null;
  data?: unknown;
}

const running = (d: Download) => d.status === 'queued' || d.status === 'downloading';

/** A recording of a live channel between two times (unix seconds; a start in the past means now). */
export interface NewRecording {
  channelId: string;
  start: number;
  end: number;
  title: string;
  subtitle?: string | null;
  poster?: string | null;
}

interface DownloadList {
  items: Download[];
  freeBytes: number | null;
  reserveBytes?: number;
  window?: DownloadWindow | null;
  deleteAfterSaveOffline?: boolean;
  autoDeleteWatchedDays?: number;
}

export function useDownloads(enabled = true) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['downloads'],
    queryFn: () => api<DownloadList>('/api/downloads'),
    enabled,
    // Every 2 s while something runs; every 30 s while a recording waits for its time.
    refetchInterval: (query) => {
      const items = query.state.data?.items ?? [];
      return items.some(running) ? 2000 : items.some((d) => d.status === 'scheduled') ? 30_000 : false;
    },
  });
  const refresh = useCallback(() => qc.invalidateQueries({ queryKey: ['downloads'] }), [qc]);
  const items = q.data?.items ?? [];
  const remove = async (id: string) => {
    await api(`/api/downloads/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await refresh();
  };
  return {
    items,
    freeBytes: q.data?.freeBytes ?? null,
    /** Space the server always keeps free (downloads stop before using it). */
    reserveBytes: q.data?.reserveBytes ?? 0,
    /** Download hours, or null for any time. */
    window: q.data?.window ?? null,
    /** Settings: delete the server file once Save offline finishes; delete watched downloads after N days (0 = off). */
    deleteAfterSaveOffline: q.data?.deleteAfterSaveOffline ?? false,
    autoDeleteWatchedDays: q.data?.autoDeleteWatchedDays ?? 0,
    isLoading: q.isLoading,
    error: q.error as Error | null,
    find: (pid: number, kind: Download['kind'], itemId: string) =>
      items.find((d) => d.portalId === pid && d.kind === kind && d.itemId === itemId),
    add: async (pid: number, body: NewDownload) => {
      await api(`/api/p/${pid}/downloads`, { method: 'POST', json: body });
      await refresh();
    },
    /** Adds several, one after another (stops at the first error, e.g. the disk is full). Returns how many were added. */
    addMany: async (pid: number, bodies: NewDownload[], onError: (err: Error, added: number) => void) => {
      let added = 0;
      try {
        for (const body of bodies) {
          await api(`/api/p/${pid}/downloads`, { method: 'POST', json: body });
          added++;
        }
      } catch (err) {
        onError(err as Error, added);
      } finally {
        await refresh();
      }
      return added;
    },
    /** Schedules a recording (or starts it now). */
    record: async (pid: number, body: NewRecording) => {
      const d = await api<Download>(`/api/p/${pid}/recordings`, { method: 'POST', json: body });
      await refresh();
      return d;
    },
    /** Stops a recording and keeps what it has (a scheduled one is cancelled). */
    stop: async (id: string) => {
      await api(`/api/downloads/${encodeURIComponent(id)}/stop`, { method: 'POST' });
      await refresh();
    },
    /** Starts a queued download now, outside the download hours. */
    start: async (id: string) => {
      await api(`/api/downloads/${encodeURIComponent(id)}/start`, { method: 'POST' });
      await refresh();
    },
    retry: async (id: string) => {
      await api(`/api/downloads/${encodeURIComponent(id)}/retry`, { method: 'POST' });
      await refresh();
    },
    remove,
    /**
     * Save offline, then (with the deleteAfterSaveOffline setting) delete the server download.
     * Only a finished save deletes anything; a failed or cancelled one leaves the server copy alone.
     */
    saveOffline: async (d: Download) => {
      if (!(await offline.save(d))) return;
      // Read the setting now: it may have changed during a long save.
      if (qc.getQueryData<DownloadList>(['downloads'])?.deleteAfterSaveOffline) await remove(d.id);
    },
  };
}

/** 1536 → "1.5 KB", 3_000_000_000 → "2.8 GB". */
/** 1 → "01:00". */
const hour = (h: number) => `${String(h).padStart(2, '0')}:00`;

/** {start: 1, end: 7} → "01:00–07:00". */
export function fmtWindow(w: DownloadWindow): string {
  return `${hour(w.start)}–${hour(w.end)}`;
}

/** Download speed: KB/s below 1 MB/s, MB/s above. */
export function fmtSpeed(bytesPerSec: number): string {
  return bytesPerSec < 1024 ** 2 ? `${Math.round(bytesPerSec / 1024)} KB/s` : `${(bytesPerSec / 1024 ** 2).toFixed(1)} MB/s`;
}

export function fmtBytes(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${i === 0 ? n : n.toFixed(n < 10 ? 1 : 0)} ${units[i]}`;
}
