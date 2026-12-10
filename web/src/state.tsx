import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useRef, type ReactNode } from 'react';
import { api } from './api';
import { useLocalStorage } from './hooks';
import type { Portal } from './types';

interface PortalCtx {
  portals: Portal[];
  portal: Portal | null;
  /** Active portal id (0 when none). */
  pid: number;
  loading: boolean;
  setActive: (id: number) => void;
}

const Ctx = createContext<PortalCtx | null>(null);

export function PortalProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const [activeId, setActive] = useLocalStorage<number | null>('lumen.portal', null);
  const q = useQuery({
    queryKey: ['portals'],
    queryFn: () => api<Portal[]>('/api/portals'),
    refetchInterval: (query) => (query.state.data?.some((p) => p.sync.running) ? 1500 : 60_000),
  });
  const portals = q.data ?? [];
  const portal = portals.find((p) => p.id === activeId) ?? portals[0] ?? null;

  // When a sync finishes, refresh everything that came from the portal.
  const wasRunning = useRef(new Map<number, boolean>());
  useEffect(() => {
    for (const p of portals) {
      const prev = wasRunning.current.get(p.id);
      if (prev && !p.sync.running) {
        qc.invalidateQueries({ predicate: (query) => query.queryKey[0] !== 'portals' && query.queryKey.includes(p.id) });
      }
      wasRunning.current.set(p.id, p.sync.running);
    }
  }, [portals, qc]);

  return (
    <Ctx.Provider value={{ portals, portal, pid: portal?.id ?? 0, loading: q.isLoading, setActive }}>{children}</Ctx.Provider>
  );
}

export function usePortal(): PortalCtx {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('usePortal outside PortalProvider');
  return ctx;
}
