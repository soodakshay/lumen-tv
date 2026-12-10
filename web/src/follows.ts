// Followed shows: the server downloads their new episodes automatically (server/src/follows.ts).
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';
import type { Follow } from './types';

export function useFollows() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['follows'], queryFn: () => api<Follow[]>('/api/follows') });
  const items = q.data ?? [];
  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ['follows'] });
    await qc.invalidateQueries({ queryKey: ['downloads'] });
  };
  return {
    items,
    find: (pid: number, kind: string, seriesId: string) => items.find((f) => f.portalId === pid && f.kind === kind && f.seriesId === seriesId),
    follow: async (pid: number, body: { kind: string; seriesId: string; title: string; poster?: string | null }) => {
      await api(`/api/p/${pid}/follows`, { method: 'POST', json: body });
      await refresh();
    },
    unfollow: async (f: Pick<Follow, 'portalId' | 'kind' | 'seriesId'>) => {
      await api(`/api/p/${f.portalId}/follows/${f.kind}/${encodeURIComponent(f.seriesId)}`, { method: 'DELETE' });
      await refresh();
    },
    /** Looks for new episodes now; returns how many were queued. */
    check: async () => {
      const r = await api<{ queued: number }>('/api/follows/check', { method: 'POST' });
      await refresh();
      return r.queued;
    },
  };
}
