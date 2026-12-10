// Live captions: the server transcribes what's playing (whisper.cpp) a little ahead of the player.
// This hook starts a job at the current position, polls new cues, restarts after a seek, and
// returns the line to show now.
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { api } from './api';

export interface Cue {
  start: number;
  end: number;
  text: string;
}
interface Poll {
  status: 'running' | 'done' | 'failed';
  error: string | null;
  from: number;
  at: number;
  cues: Cue[];
}

export const CAPTIONS_KEY = 'lumen.captions';
export const captionTiming = { pollMs: 2000 };

/** Does the server have live captions installed? */
export function useCaptionsAvailable() {
  const q = useQuery({ queryKey: ['captions-available'], queryFn: () => api<{ available: boolean }>('/api/captions'), staleTime: Infinity });
  return Boolean(q.data?.available);
}

/**
 * `source`: what the server should transcribe (a download or a play session), or null for none.
 * Returns the caption text for the current moment, a status line, and `onTime(videoSeconds)` to call
 * on every time update.
 */
export function useLiveCaptions(enabled: boolean, source: { downloadId: string } | { sessionId: string } | null, videoRef: RefObject<HTMLVideoElement | null>) {
  const [text, setText] = useState('');
  const [status, setStatus] = useState<string | null>(null);
  const job = useRef<{ id: string; from: number; at: number } | null>(null);
  const cues = useRef<Cue[]>([]);
  /** Bumped by every start/stop: a start that answers after a newer one (or after Off) is discarded. */
  const seq = useRef(0);
  const key = source ? JSON.stringify(source) : null;

  const stop = useCallback(() => {
    seq.current++;
    if (job.current) api(`/api/captions/${job.current.id}`, { method: 'DELETE' }).catch(() => {});
    job.current = null;
    cues.current = [];
  }, []);

  const start = useCallback(
    async (from: number) => {
      stop();
      const mine = ++seq.current;
      setStatus('Captions starting…');
      try {
        const r = await api<{ id: string }>('/api/captions', { method: 'POST', json: { ...JSON.parse(key!), from } });
        if (mine !== seq.current) {
          api(`/api/captions/${r.id}`, { method: 'DELETE' }).catch(() => {});
          return;
        }
        job.current = { id: r.id, from, at: from };
      } catch (err: any) {
        if (mine === seq.current) setStatus(`Captions: ${err.message}`);
      }
    },
    [key, stop],
  );

  // Start when turned on (or the source changes); stop when turned off or closed.
  useEffect(() => {
    if (!enabled || !key) return;
    start(videoRef.current!.currentTime);
    return () => {
      stop();
      setText('');
      setStatus(null);
    };
  }, [enabled, key, start, stop, videoRef]);

  // Poll new cues.
  useEffect(() => {
    if (!enabled || !key) return;
    const t = setInterval(async () => {
      const j = job.current;
      if (!j) return;
      const after = cues.current.at(-1)?.end ?? 0;
      try {
        const p = await api<Poll>(`/api/captions/${j.id}?after=${after}`);
        if (job.current !== j) return;
        j.at = p.at;
        cues.current.push(...p.cues.filter((c) => c.end > after));
        setStatus(p.status === 'failed' ? `Captions: ${p.error}` : null);
      } catch {
        // The job ended (server restart, idle): start again where the video is.
        if (job.current === j) {
          job.current = null;
          start(videoRef.current!.currentTime);
        }
      }
    }, captionTiming.pollMs);
    return () => clearInterval(t);
  }, [enabled, key, start, videoRef]);

  const onTime = useCallback(
    (t: number) => {
      const j = job.current;
      if (!enabled || !j) return;
      // Jumped back before the job's start, or far past what's transcribed: transcribe from here.
      if (t < j.from - 2 || t > j.at + 60) {
        start(t);
        return;
      }
      const now = cues.current.filter((c) => c.start <= t && c.end > t).map((c) => c.text);
      setText(now.join(' '));
    },
    [enabled, start],
  );

  return { text, status, onTime };
}
