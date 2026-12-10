import { useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../api';
import { usePortal } from '../state';
import type { PlayRequest, PlayResult } from '../types';
import { IconBack } from './Icons';
import { VideoPlayer } from './VideoPlayer';

export interface OpenPlayer {
  title: string;
  subtitle?: string;
  req: PlayRequest;
  /** Where to save resume position / recents. */
  history?: { kind: 'vod' | 'episode' | 'live'; itemId: string; poster?: string | null; data?: unknown };
}

const Ctx = createContext<{ open: (o: OpenPlayer) => void; close: () => void } | null>(null);

export function usePlayer() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('usePlayer outside PlayerProvider');
  return ctx;
}

export function PlayerProvider({ children }: { children: ReactNode }) {
  const [current, setCurrent] = useState<OpenPlayer | null>(null);
  const close = useCallback(() => setCurrent(null), []);
  return (
    <Ctx.Provider value={{ open: setCurrent, close }}>
      {children}
      {current && <PlayerOverlay key={JSON.stringify(current.req)} opts={current} onClose={close} />}
    </Ctx.Provider>
  );
}

function PlayerOverlay({ opts, onClose }: { opts: OpenPlayer; onClose: () => void }) {
  const { pid } = usePortal();
  const qc = useQueryClient();
  const [source, setSource] = useState<PlayResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pos = useRef({ position: 0, duration: 0, savedAt: 0 });

  const save = useCallback(() => {
    const h = opts.history;
    if (!h || !pid) return;
    pos.current.savedAt = Date.now();
    api(`/api/p/${pid}/history`, {
      method: 'PUT',
      json: {
        kind: h.kind,
        itemId: h.itemId,
        title: opts.title,
        poster: h.poster ?? null,
        data: h.data ?? null,
        position: pos.current.position,
        duration: pos.current.duration,
      },
    })
      .then(() => qc.invalidateQueries({ queryKey: ['history', pid] }))
      .catch(() => {});
  }, [opts, pid, qc]);

  useEffect(() => {
    let cancelled = false;
    api<PlayResult>(`/api/p/${pid}/play`, { method: 'POST', json: opts.req })
      .then((r) => {
        if (cancelled) return;
        setSource(r);
        if (opts.history?.kind === 'live') save();
      })
      .catch((e) => !cancelled && setError(e.message));
    return () => {
      cancelled = true;
    };
  }, [opts, pid, save]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      if (opts.history && opts.history.kind !== 'live' && pos.current.position > 5) save();
    };
  }, [onClose, opts, save]);

  const onTime = (position: number, duration: number) => {
    pos.current.position = position;
    pos.current.duration = duration;
    if (opts.history?.kind !== 'live' && position > 5 && Date.now() - pos.current.savedAt > 10_000) save();
  };

  return (
    <div className="player-overlay">
      <header className="player-header">
        <button className="icon-btn" onClick={onClose} aria-label="Back">
          <IconBack />
        </button>
        <div className="player-titles">
          <div className="player-title">{opts.title}</div>
          {opts.subtitle && <div className="player-subtitle">{opts.subtitle}</div>}
        </div>
      </header>
      <div className="player-stage">
        <VideoPlayer source={source} live={opts.req.kind === 'live'} onTime={onTime}>
          {error && <div className="video-error">{error}</div>}
        </VideoPlayer>
      </div>
    </div>
  );
}
