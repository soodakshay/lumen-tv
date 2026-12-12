import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { PlayResult } from '../types';
import { airplayToTv } from './CastButtons';

interface Props {
  source: PlayResult | null;
  videoRef?: RefObject<HTMLVideoElement | null>;
  live?: boolean;
  /** position/duration in seconds (includes any server-side start offset) */
  onTime?: (position: number, duration: number) => void;
  onEnded?: () => void;
  /** Shown as "Try again" on errors: the caller asks the portal for a fresh link. */
  onRetry?: () => void;
  /**
   * The stream failed or stopped loading after it had played: return true when the caller reloads it
   * (from the same point) instead of showing the error.
   */
  onLost?: () => boolean;
  children?: ReactNode;
}

/**
 * stallMs: how long the player may show the spinner (playing, nothing arriving) before it gives up.
 * checkMs: once it has played, how long it waits before asking whether its stream session is still there.
 */
export const playerTiming = { stallMs: 25_000, checkMs: 3000 };

const REPLACED = 'Another stream started on this portal (the provider allows one at a time).';

const MEDIA_ERRORS: Record<number, string> = {
  1: 'Playback aborted',
  2: 'Network error while loading the stream',
  3: 'This stream could not be decoded on this device',
  // Safari also reports a stream that failed to load (e.g. the provider answered 404) as "not supported".
  4: "Couldn't load this stream. The provider may be busy, or the format isn't supported on this device.",
};

/**
 * Plays HLS natively on Safari/iOS (AirPlay, PiP, lock screen), via hls.js elsewhere,
 * raw MPEG-TS via mpegts.js (desktop only), and progressive files directly.
 */
export function VideoPlayer({ source, videoRef, live, onTime, onEnded, onRetry, onLost, children }: Props) {
  const innerRef = useRef<HTMLVideoElement>(null);
  const ref = videoRef ?? innerRef;
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const onTimeRef = useRef(onTime);
  const onEndedRef = useRef(onEnded);
  const onLostRef = useRef(onLost);
  onTimeRef.current = onTime;
  onEndedRef.current = onEnded;
  onLostRef.current = onLost;

  useEffect(() => {
    const video = ref.current;
    setError(null);
    if (!video || !source) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    let destroyLib: (() => void) | null = null;
    let usingHlsJs = false;
    let recoveries = 0;
    let started = false;
    // The spinner: shown while the video waits for data. Waiting that long means the stream is stuck (e.g. a
    // provider that stopped answering, or the server restarted): give up rather than spin forever.
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    let checkTimer: ReturnType<typeof setTimeout> | undefined;
    const waiting = (on: boolean) => {
      setLoading(on);
      clearTimeout(stallTimer);
      clearTimeout(checkTimer);
      if (!on) return;
      stallTimer = setTimeout(() => fail(started ? 'The stream stopped loading.' : 'The stream is taking too long to start. The provider may be busy.'), playerTiming.stallMs);
      // Waiting after it played can mean the server restarted (its stream sessions are gone): ask, rather than spin on.
      if (started && source.sessionId) checkTimer = setTimeout(checkSession, playerTiming.checkMs);
    };
    /** The stream session's status: 409 replaced by a stream started elsewhere, 410 gone; 0 without an answer (or a session). */
    const sessionStatus = (): Promise<number> =>
      source.sessionId ? fetch(`/api/streams/${source.sessionId}`).then((r) => r.status, () => 0) : Promise.resolve(0);
    const checkSession = () =>
      sessionStatus().then((status) => {
        if (!cancelled && (status === 409 || status === 410)) fail('The stream stopped loading.', status);
      });
    const fail = (msg: string, status?: number) => {
      waiting(false);
      if (!started) return setError(status === 409 ? REPLACED : msg);
      // After it played: carry on from here (onLost), unless a stream started elsewhere has the provider now:
      // taking it back would stop that one, which would take it back in turn.
      (status === undefined ? sessionStatus() : Promise.resolve(status)).then((st) => {
        if (cancelled) return;
        if (st === 409) setError(REPLACED);
        else if (!onLostRef.current?.()) setError(msg);
      });
    };
    waiting(true);

    const onMeta = () => {
      if (source.seek && !usingHlsJs) video.currentTime = source.seek;
    };
    const onPlaying = () => {
      started = true;
      waiting(false);
    };
    const onWaiting = () => waiting(true);
    // Paused (or a seek while paused): not waiting for anything.
    const onPause = () => waiting(false);
    const onCanPlay = () => video.paused && waiting(false);
    const onVideoError = () => {
      if (video.error) fail(MEDIA_ERRORS[video.error.code] ?? 'Playback error');
    };
    const onTimeUpdate = () => {
      const dur = Number.isFinite(video.duration) ? video.duration : 0;
      onTimeRef.current?.(source.offset + video.currentTime, dur ? source.offset + dur : 0);
    };
    const onEnd = () => onEndedRef.current?.();
    video.addEventListener('loadedmetadata', onMeta, { once: true });
    video.addEventListener('playing', onPlaying);
    video.addEventListener('waiting', onWaiting);
    video.addEventListener('pause', onPause);
    video.addEventListener('canplay', onCanPlay);
    video.addEventListener('error', onVideoError);
    video.addEventListener('timeupdate', onTimeUpdate);
    // Also when a seek starts: browsers report the new time only once it has loaded, and a stream that breaks
    // off meanwhile (e.g. the server restarted) is reloaded from the last time reported, i.e. before the seek.
    video.addEventListener('seeking', onTimeUpdate);
    video.addEventListener('ended', onEnd);

    // hls.js / mpegts.js are only downloaded on browsers that need them (not iPhone Safari).
    const start = async () => {
      const nativeHls = video.canPlayType('application/vnd.apple.mpegurl') !== '';
      // Native HLS on Apple's WebKit (Safari, every iPhone browser: AirPlay, PiP). Chrome's newer native HLS
      // stopped with a demuxer error at gaps in a stream's audio, which hls.js plays through: hls.js there.
      let Hls: typeof import('hls.js').default | null = null;
      if (source.type === 'hls' && !(nativeHls && navigator.vendor.startsWith('Apple'))) {
        Hls = (await import('hls.js')).default;
        if (cancelled) return;
        if (!Hls.isSupported()) {
          if (!nativeHls) return fail('HLS playback is not supported in this browser');
          Hls = null; // no MSE: the browser's own HLS after all
        }
      }
      if (Hls) {
        usingHlsJs = true;
        const hls = new Hls({ backBufferLength: live ? 30 : 90, startPosition: source.seek || -1 });
        destroyLib = () => hls.destroy();
        hls.on(Hls.Events.ERROR, (_e, d) => {
          // The stream session is gone (410) or replaced (409): retrying its segments can't help.
          const code = d.response?.code;
          if (code === 409 || code === 410) return fail('The stream stopped loading.', code);
          if (!d.fatal) return;
          if (recoveries++ < 3) {
            if (d.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
            else hls.startLoad();
            return;
          }
          fail(d.response?.code ? `Stream error (HTTP ${d.response.code})` : `Stream error: ${d.details}`);
        });
        hls.loadSource(source.url);
        hls.attachMedia(video);
      } else if (source.type === 'ts') {
        const { default: mpegts } = await import('mpegts.js');
        if (cancelled) return;
        if (!mpegts.getFeatureList().mseLivePlayback) {
          return fail('This channel needs ffmpeg on the server to play on this device.');
        }
        const ts = mpegts.createPlayer(
          { type: 'mpegts', isLive: true, url: new URL(source.url, location.href).href },
          { enableStashBuffer: false, liveBufferLatencyChasing: true },
        );
        destroyLib = () => ts.destroy();
        ts.attachMediaElement(video);
        ts.load();
        ts.on(mpegts.Events.ERROR, (type: string, detail: string) => fail(`Stream error: ${type} ${detail}`));
      } else {
        video.src = source.url;
      }
      // Autoplay can be refused (iOS needs a tap); native controls stay available.
      await video.play().catch(() => waiting(false));
    };
    start().catch((e) => fail(String(e?.message ?? e)));

    return () => {
      cancelled = true;
      clearTimeout(stallTimer);
      clearTimeout(checkTimer);
      video.removeEventListener('loadedmetadata', onMeta);
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('waiting', onWaiting);
      video.removeEventListener('pause', onPause);
      video.removeEventListener('canplay', onCanPlay);
      video.removeEventListener('error', onVideoError);
      video.removeEventListener('timeupdate', onTimeUpdate);
      video.removeEventListener('seeking', onTimeUpdate);
      video.removeEventListener('ended', onEnd);
      destroyLib?.();
      video.removeAttribute('src');
      video.load();
    };
  }, [source, live, ref]);

  return (
    <div className="video-wrap">
      {/* No native control bar until there is something to play (an empty one just clutters the idle player). */}
      <video
        ref={ref}
        playsInline
        controls={Boolean(source)}
        preload="auto"
        // AirPlay of the video itself only when this device allows it (Settings): otherwise iOS keeps the video
        // on the phone, so Screen Mirroring shows it (see airplayToTv). Safari switches to picture in picture when
        // you leave the app while it plays.
        {...(airplayToTv() ? { 'x-webkit-airplay': 'allow' } : { 'x-webkit-airplay': 'deny', disableremoteplayback: '' })}
        {...{ autopictureinpicture: 'true' }}
      />
      {loading && !error && <div className="video-spinner" aria-label="Loading" />}
      {error && (
        <div className="video-error">
          <span>{error}</span>
          {onRetry && (
            <button className="btn" onClick={onRetry}>
              Try again
            </button>
          )}
        </div>
      )}
      {children}
    </div>
  );
}
