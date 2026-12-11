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
 * `startAt`: where a source that is still loading will start playing (its resume point), in video seconds.
 * `onGone`: the play session no longer exists on the server (it restarted): the caller asks for the stream again.
 * Returns the caption text for the current moment, a status line, and `onTime(videoSeconds)` to call
 * on every time update.
 */
export function useLiveCaptions(
  enabled: boolean,
  source: { downloadId: string } | { sessionId: string } | null,
  videoRef: RefObject<HTMLVideoElement | null>,
  startAt?: number,
  onGone?: () => void,
) {
  const [text, setText] = useState('');
  const [status, setStatus] = useState<string | null>(null);
  const job = useRef<{ id: string; from: number; at: number } | null>(null);
  const cues = useRef<Cue[]>([]);
  /**
   * Parts earlier jobs (of this source) transcribed, [from, to) seconds: their cues are kept, so seeking back
   * into them shows captions at once instead of starting over.
   */
  const done = useRef<{ from: number; to: number }[]>([]);
  /** Bumped by every start/stop: a start that answers after a newer one (or after Off) is discarded. */
  const seq = useRef(0);
  const key = source ? JSON.stringify(source) : null;
  const startAtRef = useRef(startAt);
  startAtRef.current = startAt;
  const onGoneRef = useRef(onGone);
  onGoneRef.current = onGone;

  /** Ends the running job (the server stops it). */
  const end = useCallback(() => {
    seq.current++;
    if (job.current) api(`/api/captions/${job.current.id}`, { method: 'DELETE' }).catch(() => {});
    job.current = null;
  }, []);

  const stop = useCallback(() => {
    end();
    cues.current = [];
    done.current = [];
  }, [end]);

  const start = useCallback(
    async (from: number) => {
      // Keep what is transcribed before `from`; everything after it is transcribed again by the new job.
      const prev = job.current;
      if (prev) done.current.push({ from: prev.from, to: prev.at });
      end();
      done.current = done.current.map((r) => ({ from: r.from, to: Math.min(r.to, from) })).filter((r) => r.to > r.from);
      cues.current = cues.current.filter((c) => c.start < from).map((c) => ({ ...c, end: Math.min(c.end, from) }));
      setText(''); // never leave the line from before the seek on screen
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
        if (mine !== seq.current) return;
        setStatus(`Captions: ${err.message}`);
        if (err.status === 410) onGoneRef.current?.();
      }
    },
    [key, end],
  );

  // Start when turned on (or the source changes); stop when turned off or closed. A source that is still
  // loading reads 0 here: start where it will play instead of transcribing (and fetching) the wrong part.
  useEffect(() => {
    if (!enabled || !key) return;
    const v = videoRef.current!;
    start(v.readyState > 0 ? v.currentTime : (startAtRef.current ?? v.currentTime));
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
      if (!enabled) return;
      const j = job.current;
      if (!j) {
        setText(''); // starting (or failed): nothing to show for this moment yet
        return;
      }
      // Outside what this job covers (back before its start, or far past what it has transcribed) and
      // outside what earlier jobs transcribed: transcribe from here.
      const inJob = t >= j.from - 2 && t <= j.at + 60;
      if (!inJob && !done.current.some((r) => t >= r.from && t < r.to)) {
        start(t);
        return;
      }
      const now = cues.current.filter((c) => c.start <= t && c.end > t).map((c) => c.text);
      setText(now.join(' '));
    },
    [enabled, start],
  );

  // A seek: browsers report the new time (timeupdate) only once it has loaded, which can take seconds. The line
  // from before the seek must not stay up meanwhile.
  useEffect(() => {
    if (!enabled) return;
    const v = videoRef.current!;
    const onSeeking = () => onTime(v.currentTime);
    v.addEventListener('seeking', onSeeking);
    return () => v.removeEventListener('seeking', onSeeking);
  }, [enabled, onTime, videoRef]);

  return { text, status, onTime };
}
