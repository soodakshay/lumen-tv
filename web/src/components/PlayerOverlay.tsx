import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, parseJson } from '../api';
import { CAPTIONS_KEY, useCaptionsAvailable, useLiveCaptions } from '../captions';
import { offline } from '../offline';
import { usePortal } from '../state';
import type { PlayRequest, PlayResult } from '../types';
import { CastButtons } from './CastButtons';
import { IconBack, IconClose, IconExpand, IconShrink, IconSpeech, IconStartOver } from './Icons';
import { useTracks } from '../tracks';
import { VideoPlayer } from './VideoPlayer';

export interface OpenPlayer {
  title: string;
  subtitle?: string;
  req: PlayRequest;
  /** Where to save resume position / recents (portalId defaults to the active portal). */
  history?: {
    kind: 'vod' | 'episode' | 'live';
    itemId: string;
    poster?: string | null;
    data?: unknown;
    portalId?: number;
  };
  /** Play a download instead of asking the portal: the copy on this device, or the server's file. */
  file?: { downloadId: string; device?: boolean };
  /** The episode after this one (Up next at the end), if any. */
  next?: () => OpenPlayer | undefined;
}

/** The server's file: a signed link (works for AirPlay receivers, which lack the login cookie), else the plain one. */
async function serverFileUrl(id: string): Promise<string> {
  const plain = `/api/downloads/${encodeURIComponent(id)}/file`;
  return api<{ url: string }>(`${plain.slice(0, -5)}/link`).then(
    (r) => r.url,
    () => plain,
  );
}

/** The player source for a downloaded file (a blob: URL for device copies). */
async function fileSource(file: NonNullable<OpenPlayer['file']>, seek: number): Promise<PlayResult> {
  const url = file.device ? await offline.url(file.downloadId) : await serverFileUrl(file.downloadId);
  return { sessionId: '', url, type: 'file', offset: 0, seek };
}

const FILL_KEY = 'lumen.fill';
/** Up next shows this many seconds before the end; the next episode starts this long after it ends. */
const UP_NEXT_BEFORE_S = 30;
const UP_NEXT_COUNTDOWN_S = 5;

/** Where a show's intro was skipped: Skip intro is offered between `from` and `to` in its other episodes. */
interface Intro {
  from: number;
  to: number;
}
const introKey = (req: PlayRequest) => (req.kind === 'episode' ? `lumen.intro.${String((req as { seriesId?: unknown }).seriesId)}` : null);
function loadIntro(key: string | null): Intro | null {
  return key ? parseJson<Intro | null>(localStorage.getItem(key), null) : null;
}
const IDLE_MS = 3000;
/** A stream that breaks off while playing restarts by itself at most once in this time. */
const LOST_RETRY_MS = 60_000;

const Ctx = createContext<{
  open: (o: OpenPlayer) => void;
  close: () => void;
} | null>(null);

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
      {current && <PlayerOverlay key={JSON.stringify([current.req, current.file])} opts={current} onClose={close} />}
    </Ctx.Provider>
  );
}

function PlayerOverlay({ opts, onClose }: { opts: OpenPlayer; onClose: () => void }) {
  const { pid } = usePortal();
  const qc = useQueryClient();
  const [source, setSource] = useState<PlayResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Bumped by "Try again": asks the portal for a fresh link. */
  const [attempt, setAttempt] = useState(0);
  const videoRef = useRef<HTMLVideoElement>(null);
  // Fill: zoom the video to cover the screen (crops the edges). Remembered on this device.
  const [fill, setFill] = useState(() => localStorage.getItem(FILL_KEY) === '1');
  const toggleFill = () => {
    localStorage.setItem(FILL_KEY, fill ? '0' : '1');
    setFill(!fill);
  };
  // Idle: no touch for a few seconds. In phone landscape the title bar then fades out (CSS).
  const [idle, setIdle] = useState(false);
  const idleTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const wake = useCallback(() => {
    setIdle(false);
    clearTimeout(idleTimer.current);
    idleTimer.current = setTimeout(() => setIdle(true), IDLE_MS);
  }, []);
  useEffect(() => {
    wake();
    return () => clearTimeout(idleTimer.current);
  }, [wake]);
  const pos = useRef({ position: 0, duration: 0, savedAt: 0 });

  // Up next: a card near the end; when the video ends, the next episode starts after a short countdown.
  const next = useMemo(() => opts.next?.(), [opts]);
  const player = usePlayer();
  const [upNext, setUpNext] = useState<'hidden' | 'shown' | 'dismissed'>('hidden');
  const [countdown, setCountdown] = useState<number | null>(null);
  const playNext = useCallback(() => next && player.open(next), [next, player]);
  useEffect(() => {
    if (countdown == null) return;
    if (countdown <= 0) {
      playNext();
      return;
    }
    const t = setTimeout(() => setCountdown(countdown - 1), 1000);
    return () => clearTimeout(t);
  }, [countdown, playNext]);
  const dismissUpNext = () => {
    setUpNext('dismissed');
    setCountdown(null);
  };
  const onEnded = () => {
    if (next && upNext !== 'dismissed') {
      setUpNext('shown');
      setCountdown(UP_NEXT_COUNTDOWN_S);
    }
  };

  /** Asks the portal again, from `resumeAt` (seconds) for movies and episodes. */
  const [resumeAt, setResumeAt] = useState<number | null>(null);
  const restartHere = useCallback(() => {
    setSource(null);
    setResumeAt(Math.floor(pos.current.position));
  }, []);

  // Start over (movies and episodes). A stream converted from a later point (resume, CC turned on) can't seek
  // before it, so that one is asked for again from 0; anything else just seeks.
  const startOver = () => {
    setUpNext('hidden');
    setCountdown(null);
    if (source!.offset > 0) {
      setSource(null);
      setResumeAt(0);
    } else {
      videoRef.current!.currentTime = 0;
      videoRef.current!.play().catch(() => {});
    }
  };

  // Live captions (CC): transcribed on the server, for movies and episodes (not live TV, not offline copies).
  // The server reads the same stream as the player (its own proxy and segment cache), never a second one.
  const captionsAvailable = useCaptionsAvailable();
  const [captionsOn, setCaptionsOn] = useState(() => localStorage.getItem(CAPTIONS_KEY) === '1');
  const captionSource = opts.file ? { downloadId: opts.file.downloadId } : source ? { sessionId: source.sessionId } : null;
  const canCaption = captionsAvailable && opts.req.kind !== 'live';
  // Session gone (server restarted): the stream is asked for again, from here.
  const captions = useLiveCaptions(captionsOn && canCaption && Boolean(source), captionSource, videoRef, source?.seek, () => onLost());
  const toggleCaptions = () => {
    localStorage.setItem(CAPTIONS_KEY, captionsOn ? '0' : '1');
    setCaptionsOn(!captionsOn);
  };

  // Audio & subtitles. Choosing another audio track of a server-converted stream restarts it there.
  const status = useQuery({ queryKey: ['status'], queryFn: () => api<{ settings: { audioLanguage?: string } }>('/api/status') });
  const [audioChoice, setAudioChoice] = useState<number | null>(null);
  const onServerAudio = useCallback(
    (index: number) => {
      restartHere();
      setAudioChoice(index);
    },
    [restartHere],
  );
  const tracks = useTracks(videoRef, source, status.data?.settings.audioLanguage ?? '', onServerAudio);
  const [tracksOpen, setTracksOpen] = useState(false);
  const hasTracks = tracks.audio.length > 1 || tracks.subtitles.length > 0;

  // Skip intro: learnt per show from a forward skip early in an episode.
  const iKey = introKey(opts.req);
  const [intro, setIntro] = useState(() => loadIntro(iKey));
  const [inIntro, setInIntro] = useState(false);
  const skipping = useRef(false);
  const skipIntro = () => {
    skipping.current = true;
    videoRef.current!.currentTime = Math.max(0, intro!.to - source!.offset);
    setInIntro(false);
  };

  const save = useCallback(() => {
    const h = opts.history;
    const portalId = h?.portalId ?? pid;
    if (!h || !portalId) return;
    pos.current.savedAt = Date.now();
    api(`/api/p/${portalId}/history`, {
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
      .then(() => qc.invalidateQueries({ queryKey: ['history', portalId] }))
      .catch(() => {});
  }, [opts, pid, qc]);

  /** Try again (asks the portal for a fresh link), continuing from where the video was. */
  const retry = () => {
    setSource(null);
    setError(null);
    if (pos.current.position > 0) setResumeAt(Math.floor(pos.current.position));
    setAttempt((a) => a + 1);
  };
  // The stream broke off while playing (provider connection lost, server restarted): carry on from the same
  // point without asking, unless that already happened in the last minute.
  const lostAt = useRef(0);
  const onLost = () => {
    if (Date.now() - lostAt.current < LOST_RETRY_MS) return false;
    lostAt.current = Date.now();
    retry();
    return true;
  };

  useEffect(() => {
    let cancelled = false;
    let blob: string | null = null;
    const start = resumeAt ?? ('start' in opts.req ? Number(opts.req.start) || 0 : 0);
    const request = opts.file
      ? fileSource(opts.file, start)
      : api<PlayResult>(`/api/p/${pid}/play`, {
          method: 'POST',
          json: {
            ...opts.req,
            ...(audioChoice != null && { audio: audioChoice }),
            ...(resumeAt != null && opts.req.kind !== 'live' && { start: resumeAt }),
          },
        });
    request
      .then((r) => {
        if (r.url.startsWith('blob:')) blob = r.url;
        if (cancelled) return;
        setSource(r);
        if (opts.history?.kind === 'live') save();
      })
      .catch((e) => !cancelled && setError(e.message))
      .finally(() => cancelled && blob && URL.revokeObjectURL(blob));
    return () => {
      cancelled = true;
      if (blob) URL.revokeObjectURL(blob);
    };
  }, [opts, pid, save, attempt, audioChoice, resumeAt]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      if (opts.history && opts.history.kind !== 'live' && pos.current.position > 5) save();
    };
  }, [onClose, opts, save]);

  const onTime = (position: number, duration: number) => {
    captions.onTime(videoRef.current!.currentTime);
    const prev = pos.current.position;
    // A jump of 20 s+ forward from inside the first 5 minutes (not the initial resume seek): an intro skip.
    if (iKey && !skipping.current && prev >= 1 && prev < 300 && position - prev > 20 && position < 600) {
      const learnt = { from: Math.max(0, Math.floor(prev) - 10), to: Math.round(position) };
      localStorage.setItem(iKey, JSON.stringify(learnt));
      setIntro(learnt);
    }
    skipping.current = false;
    setInIntro(Boolean(intro && position >= intro.from && position < intro.to - 3));
    if (next && upNext === 'hidden' && duration > 120 && duration - position <= UP_NEXT_BEFORE_S) setUpNext('shown');
    pos.current.position = position;
    pos.current.duration = duration;
    if (opts.history?.kind !== 'live' && position > 5 && Date.now() - pos.current.savedAt > 10_000) save();
  };

  return (
    <div className={`player-overlay${fill ? ' fill' : ''}${idle ? ' idle' : ''}`} onPointerDown={wake}>
      <header className="player-header">
        <button className="icon-btn" onClick={onClose} aria-label="Back">
          <IconBack />
        </button>
        <div className="player-titles">
          <div className="player-title">{opts.title}</div>
          {opts.subtitle && <div className="player-subtitle">{opts.subtitle}</div>}
        </div>
        <div className="player-actions">
          {source && opts.req.kind !== 'live' && (
            <button className="icon-btn" onClick={startOver} aria-label="Play from the beginning" title="Play from the beginning">
              <IconStartOver />
            </button>
          )}
          {canCaption && (
            <button
              className={`icon-btn player-cc${captionsOn ? ' on' : ''}`}
              onClick={toggleCaptions}
              aria-pressed={captionsOn}
              aria-label={captionsOn ? 'Turn live captions off' : 'Turn live captions on'}
              title="Live captions (made from the audio on the server)"
            >
              CC
            </button>
          )}
          {hasTracks && (
            <button
              className={`icon-btn${tracksOpen ? ' on' : ''}`}
              onClick={() => setTracksOpen(!tracksOpen)}
              aria-expanded={tracksOpen}
              aria-label="Audio and subtitles"
              title="Audio and subtitles"
            >
              <IconSpeech />
            </button>
          )}
          <CastButtons videoRef={videoRef} />
          <button
            className="icon-btn player-fit"
            onClick={toggleFill}
            aria-pressed={fill}
            aria-label={fill ? 'Fit the whole picture' : 'Fill the screen'}
            title={fill ? 'Fit the whole picture' : 'Fill the screen (crops the edges)'}
          >
            {fill ? <IconShrink /> : <IconExpand />}
          </button>
        </div>
      </header>
      <div className="player-stage">
        <VideoPlayer videoRef={videoRef} source={source} live={opts.req.kind === 'live'} onTime={onTime} onEnded={onEnded} onRetry={retry} onLost={onLost}>
          {captionsOn && canCaption && (captions.text || captions.status) && (
            <div className="live-captions" aria-live="off">
              {captions.text ? <span>{captions.text}</span> : <span className="live-captions-status">{captions.status}</span>}
            </div>
          )}
          {tracksOpen && hasTracks && (
            <div className="track-menu" role="dialog" aria-label="Audio and subtitles">
              {tracks.audio.length > 1 && (
                <section>
                  <h3>Audio</h3>
                  {tracks.audio.map((t, i) => (
                    <button
                      key={i}
                      className={t.selected ? 'selected' : ''}
                      aria-pressed={t.selected}
                      onClick={() => {
                        tracks.pickAudio(i);
                        setTracksOpen(false);
                      }}
                    >
                      {t.label}
                    </button>
                  ))}
                </section>
              )}
              {tracks.subtitles.length > 0 && (
                <section>
                  <h3>Subtitles</h3>
                  {[{ label: 'Off', selected: !tracks.subtitles.some((t) => t.selected) }, ...tracks.subtitles].map((t, i) => (
                    <button
                      key={i}
                      className={t.selected ? 'selected' : ''}
                      aria-pressed={t.selected}
                      onClick={() => {
                        tracks.pickSubtitle(i - 1);
                        setTracksOpen(false);
                      }}
                    >
                      {t.label}
                    </button>
                  ))}
                </section>
              )}
            </div>
          )}
          {inIntro && (
            <button className="btn skip-intro" onClick={skipIntro}>
              Skip intro
            </button>
          )}
          {next && upNext === 'shown' && (
            <div className="up-next" role="status">
              <div className="up-next-text">
                <span className="up-next-label">{countdown != null ? `Next episode in ${countdown}s` : 'Up next'}</span>
                <span className="up-next-title">{next.subtitle?.split(' · ').pop() ?? next.title}</span>
              </div>
              <button className="btn small primary" onClick={playNext}>
                Play now
              </button>
              <button className="icon-btn" onClick={dismissUpNext} aria-label="Hide up next">
                <IconClose width={16} height={16} />
              </button>
            </div>
          )}
          {error && (
            <div className="video-error">
              <span>{error}</span>
              <button className="btn" onClick={retry}>
                Try again
              </button>
            </div>
          )}
        </VideoPlayer>
      </div>
    </div>
  );
}
