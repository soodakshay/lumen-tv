import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { PlayResult } from '../types';

interface Props {
  source: PlayResult | null;
  videoRef?: RefObject<HTMLVideoElement | null>;
  live?: boolean;
  /** position/duration in seconds (includes any server-side start offset) */
  onTime?: (position: number, duration: number) => void;
  onEnded?: () => void;
  /** Shown as "Try again" on errors: the caller asks the portal for a fresh link. */
  onRetry?: () => void;
  children?: ReactNode;
}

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
export function VideoPlayer({ source, videoRef, live, onTime, onEnded, onRetry, children }: Props) {
  const innerRef = useRef<HTMLVideoElement>(null);
  const ref = videoRef ?? innerRef;
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const onTimeRef = useRef(onTime);
  const onEndedRef = useRef(onEnded);
  onTimeRef.current = onTime;
  onEndedRef.current = onEnded;

  useEffect(() => {
    const video = ref.current;
    setError(null);
    if (!video || !source) {
      setLoading(false);
      return;
    }
    setLoading(true);
    let cancelled = false;
    let destroyLib: (() => void) | null = null;
    let usingHlsJs = false;
    let recoveries = 0;
    const fail = (msg: string) => {
      setError(msg);
      setLoading(false);
    };

    const onMeta = () => {
      if (source.seek && !usingHlsJs) video.currentTime = source.seek;
    };
    const onPlaying = () => setLoading(false);
    const onWaiting = () => setLoading(true);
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
    video.addEventListener('error', onVideoError);
    video.addEventListener('timeupdate', onTimeUpdate);
    video.addEventListener('ended', onEnd);

    // hls.js / mpegts.js are only downloaded on browsers that need them (not iPhone Safari).
    const start = async () => {
      const nativeHls = video.canPlayType('application/vnd.apple.mpegurl') !== '';
      if (source.type === 'hls' && !nativeHls) {
        const { default: Hls } = await import('hls.js');
        if (cancelled) return;
        if (!Hls.isSupported()) return fail('HLS playback is not supported in this browser');
        usingHlsJs = true;
        const hls = new Hls({ backBufferLength: live ? 30 : 90, startPosition: source.seek || -1 });
        destroyLib = () => hls.destroy();
        hls.on(Hls.Events.ERROR, (_e, d) => {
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
      await video.play().catch(() => setLoading(false));
    };
    start().catch((e) => fail(String(e?.message ?? e)));

    return () => {
      cancelled = true;
      video.removeEventListener('loadedmetadata', onMeta);
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('waiting', onWaiting);
      video.removeEventListener('error', onVideoError);
      video.removeEventListener('timeupdate', onTimeUpdate);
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
        // AirPlay allowed; Safari switches to picture in picture when you leave the app while it plays.
        {...{ 'x-webkit-airplay': 'allow', autopictureinpicture: 'true' }}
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
