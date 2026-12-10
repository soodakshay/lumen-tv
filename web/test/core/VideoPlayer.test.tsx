import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createRef, type RefObject } from 'react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { VideoPlayer } from '../../src/components/VideoPlayer';
import type { PlayResult } from '../../src/types';

type Handler = (...args: any[]) => void;

const libs = vi.hoisted(() => {
  const state = {
    hlsSupported: true,
    hlsThrow: undefined as unknown,
    hlsInstances: [] as any[],
    mseLive: true,
    tsPlayers: [] as any[],
    tsCreateArgs: [] as unknown[][],
  };
  class FakeHls {
    static isSupported = () => state.hlsSupported;
    static Events = { ERROR: 'hlsError' };
    static ErrorTypes = { MEDIA_ERROR: 'mediaError', NETWORK_ERROR: 'networkError' };
    config: unknown;
    handlers: Record<string, Handler> = {};
    on = vi.fn((ev: string, h: Handler) => {
      this.handlers[ev] = h;
    });
    loadSource = vi.fn();
    attachMedia = vi.fn();
    recoverMediaError = vi.fn();
    startLoad = vi.fn();
    destroy = vi.fn();
    constructor(config: unknown) {
      if (state.hlsThrow !== undefined) throw state.hlsThrow;
      this.config = config;
      state.hlsInstances.push(this);
    }
  }
  const mpegts = {
    Events: { ERROR: 'tsError' },
    getFeatureList: () => ({ mseLivePlayback: state.mseLive }),
    createPlayer: (...args: unknown[]) => {
      state.tsCreateArgs.push(args);
      const handlers: Record<string, Handler> = {};
      const p = {
        handlers,
        attachMediaElement: vi.fn(),
        load: vi.fn(),
        on: vi.fn((ev: string, h: Handler) => {
          handlers[ev] = h;
        }),
        destroy: vi.fn(),
      };
      state.tsPlayers.push(p);
      return p;
    },
  };
  return { state, FakeHls, mpegts };
});

vi.mock('hls.js', () => ({ default: libs.FakeHls }));
vi.mock('mpegts.js', () => ({ default: libs.mpegts }));

const play = vi.mocked(HTMLMediaElement.prototype.play);
const canPlayType = vi.mocked(HTMLMediaElement.prototype.canPlayType);
const load = vi.mocked(HTMLMediaElement.prototype.load);

beforeEach(() => {
  Object.assign(libs.state, { hlsSupported: true, hlsThrow: undefined, hlsInstances: [], mseLive: true, tsPlayers: [], tsCreateArgs: [] });
  play.mockClear();
  load.mockClear();
  canPlayType.mockClear();
});

const src = (over: Partial<PlayResult> = {}): PlayResult => ({ sessionId: 's', url: '/stream/1.m3u8', type: 'hls', offset: 0, seek: 0, ...over });
const video = () => document.querySelector('video')!;
const spinner = () => screen.queryByLabelText('Loading');
const setMedia = (el: HTMLVideoElement, props: Record<string, unknown>) => {
  for (const [k, v] of Object.entries(props)) Object.defineProperty(el, k, { configurable: true, writable: true, value: v });
};

describe('without a source', () => {
  test('renders an idle video with children and does nothing', () => {
    render(
      <VideoPlayer source={null}>
        <span>child</span>
      </VideoPlayer>,
    );
    expect(video()).toHaveAttribute('playsinline');
    // No native control bar while idle.
    expect(video()).not.toHaveAttribute('controls');
    expect(spinner()).toBeNull();
    expect(screen.getByText('child')).toBeInTheDocument();
    expect(play).not.toHaveBeenCalled();
  });

  test('stays idle if the caller-provided ref never resolves to an element', () => {
    const ref = {
      get current() {
        return null;
      },
      set current(_v) {},
    } as RefObject<HTMLVideoElement | null>;
    render(<VideoPlayer source={src({ type: 'file' })} videoRef={ref} />);
    expect(spinner()).toBeNull();
    expect(play).not.toHaveBeenCalled();
  });
});

describe('progressive files', () => {
  test('plays directly, tracks loading state, seeks, reports time and end', async () => {
    const onTime = vi.fn();
    const onEnded = vi.fn();
    const ref = createRef<HTMLVideoElement>();
    const { unmount } = render(<VideoPlayer source={src({ type: 'file', url: '/f.mp4', seek: 42, offset: 100 })} videoRef={ref} onTime={onTime} onEnded={onEnded} />);
    expect(ref.current).toBe(video());
    expect(video()).toHaveAttribute('controls');
    expect(spinner()).toBeInTheDocument();
    await waitFor(() => expect(play).toHaveBeenCalled());
    expect(video().getAttribute('src')).toBe('/f.mp4');

    fireEvent(video(), new Event('loadedmetadata'));
    expect(video().currentTime).toBe(42);

    fireEvent.playing(video());
    expect(spinner()).toBeNull();
    fireEvent.waiting(video());
    expect(spinner()).toBeInTheDocument();
    fireEvent.playing(video());

    setMedia(video(), { currentTime: 5, duration: 60 });
    fireEvent.timeUpdate(video());
    expect(onTime).toHaveBeenLastCalledWith(105, 160);
    setMedia(video(), { duration: Infinity });
    fireEvent.timeUpdate(video());
    expect(onTime).toHaveBeenLastCalledWith(105, 0);

    fireEvent.ended(video());
    expect(onEnded).toHaveBeenCalledTimes(1);

    unmount();
    expect(load).toHaveBeenCalled();
  });

  test('no seek, no callbacks: events are harmless', async () => {
    render(<VideoPlayer source={src({ type: 'file', url: '/f.mp4' })} />);
    await waitFor(() => expect(play).toHaveBeenCalled());
    setMedia(video(), { currentTime: 3 });
    fireEvent(video(), new Event('loadedmetadata'));
    expect(video().currentTime).toBe(3);
    fireEvent.timeUpdate(video());
    fireEvent.ended(video());
  });

  test('media errors map to readable messages', async () => {
    render(<VideoPlayer source={src({ type: 'file' })} />);
    await waitFor(() => expect(play).toHaveBeenCalled());

    setMedia(video(), { error: null });
    fireEvent.error(video());
    expect(document.querySelector('.video-error')).toBeNull();

    setMedia(video(), { error: { code: 3 } });
    fireEvent.error(video());
    expect(screen.getByText('This stream could not be decoded on this device')).toBeInTheDocument();
    expect(spinner()).toBeNull();

    setMedia(video(), { error: { code: 99 } });
    fireEvent.error(video());
    expect(screen.getByText('Playback error')).toBeInTheDocument();
    // No retry handler: no button.
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  test('"not supported" explains it may be a load failure, and offers Try again', async () => {
    const onRetry = vi.fn();
    render(<VideoPlayer source={src({ type: 'file' })} onRetry={onRetry} />);
    await waitFor(() => expect(play).toHaveBeenCalled());
    setMedia(video(), { error: { code: 4 } });
    fireEvent.error(video());
    expect(screen.getByText("Couldn't load this stream. The provider may be busy, or the format isn't supported on this device.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  test('refused autoplay just clears the spinner', async () => {
    play.mockRejectedValueOnce(new Error('NotAllowedError'));
    render(<VideoPlayer source={src({ type: 'file' })} />);
    await waitFor(() => expect(spinner()).toBeNull());
    expect(document.querySelector('.video-error')).toBeNull();
  });

  test('a new source clears the previous error', async () => {
    const { rerender } = render(<VideoPlayer source={src({ type: 'file' })} />);
    await waitFor(() => expect(play).toHaveBeenCalled());
    setMedia(video(), { error: { code: 2 } });
    fireEvent.error(video());
    expect(screen.getByText('Network error while loading the stream')).toBeInTheDocument();
    rerender(<VideoPlayer source={src({ type: 'file', url: '/other.mp4' })} />);
    expect(screen.queryByText('Network error while loading the stream')).toBeNull();
    await waitFor(() => expect(video().getAttribute('src')).toBe('/other.mp4'));
  });
});

describe('HLS', () => {
  test('Safari plays HLS natively', async () => {
    canPlayType.mockReturnValueOnce('maybe');
    render(<VideoPlayer source={src({ seek: 10 })} />);
    await waitFor(() => expect(play).toHaveBeenCalled());
    expect(video().getAttribute('src')).toBe('/stream/1.m3u8');
    expect(libs.state.hlsInstances).toHaveLength(0);
    fireEvent(video(), new Event('loadedmetadata'));
    expect(video().currentTime).toBe(10);
  });

  test('other browsers use hls.js, which owns seeking', async () => {
    const { unmount } = render(<VideoPlayer source={src({ seek: 30 })} />);
    await waitFor(() => expect(play).toHaveBeenCalled());
    const hls = libs.state.hlsInstances[0];
    expect(hls.config).toEqual({ backBufferLength: 90, startPosition: 30 });
    expect(hls.loadSource).toHaveBeenCalledWith('/stream/1.m3u8');
    expect(hls.attachMedia).toHaveBeenCalledWith(video());
    expect(video().getAttribute('src')).toBeNull();
    setMedia(video(), { currentTime: 0 });
    fireEvent(video(), new Event('loadedmetadata'));
    expect(video().currentTime).toBe(0);
    unmount();
    expect(hls.destroy).toHaveBeenCalled();
  });

  test('live streams keep a shorter back buffer and start at the live edge', async () => {
    render(<VideoPlayer source={src()} live />);
    await waitFor(() => expect(libs.state.hlsInstances).toHaveLength(1));
    expect(libs.state.hlsInstances[0].config).toEqual({ backBufferLength: 30, startPosition: -1 });
  });

  test('unsupported browsers get a message', async () => {
    libs.state.hlsSupported = false;
    render(<VideoPlayer source={src()} />);
    expect(await screen.findByText('HLS playback is not supported in this browser')).toBeInTheDocument();
    expect(play).not.toHaveBeenCalled();
    expect(spinner()).toBeNull();
  });

  test('recovers from up to three fatal errors, then reports the HTTP status', async () => {
    render(<VideoPlayer source={src()} />);
    await waitFor(() => expect(libs.state.hlsInstances).toHaveLength(1));
    const hls = libs.state.hlsInstances[0];
    const fire = (d: object) => act(() => hls.handlers.hlsError('hlsError', d));

    fire({ fatal: false, type: 'networkError', details: 'fragLoadError' });
    expect(hls.startLoad).not.toHaveBeenCalled();
    fire({ fatal: true, type: 'mediaError', details: 'bufferStalled' });
    expect(hls.recoverMediaError).toHaveBeenCalledTimes(1);
    fire({ fatal: true, type: 'networkError', details: 'manifestLoadError' });
    fire({ fatal: true, type: 'networkError', details: 'manifestLoadError' });
    expect(hls.startLoad).toHaveBeenCalledTimes(2);
    expect(document.querySelector('.video-error')).toBeNull();

    fire({ fatal: true, type: 'networkError', details: 'manifestLoadError', response: { code: 403 } });
    expect(screen.getByText('Stream error (HTTP 403)')).toBeInTheDocument();
  });

  test.each([
    ['no response', undefined],
    ['response without a status', { code: 0 }],
  ])('fatal error message falls back to details (%s)', async (_n, response) => {
    render(<VideoPlayer source={src()} />);
    await waitFor(() => expect(libs.state.hlsInstances).toHaveLength(1));
    const hls = libs.state.hlsInstances[0];
    for (let i = 0; i < 4; i++) act(() => hls.handlers.hlsError('hlsError', { fatal: true, type: 'networkError', details: 'levelLoadError', response }));
    expect(screen.getByText('Stream error: levelLoadError')).toBeInTheDocument();
  });

  test.each([
    ['an Error', new Error('boom'), 'boom'],
    ['a string', 'kaput', 'kaput'],
    ['nothing', null, 'null'],
  ])('setup failures throwing %s are shown', async (_n, thrown, message) => {
    libs.state.hlsThrow = thrown;
    render(<VideoPlayer source={src()} />);
    expect((await screen.findByText(message)).closest('.video-error')).not.toBeNull();
  });

  test('unmounting before hls.js loads does not start playback', async () => {
    const { unmount } = render(<VideoPlayer source={src()} />);
    unmount();
    await new Promise((r) => setTimeout(r, 20));
    expect(libs.state.hlsInstances).toHaveLength(0);
    expect(play).not.toHaveBeenCalled();
  });
});

describe('MPEG-TS', () => {
  test('plays through mpegts.js with an absolute url and reports its errors', async () => {
    const { unmount } = render(<VideoPlayer source={src({ type: 'ts', url: '/api/ts/1' })} live />);
    await waitFor(() => expect(play).toHaveBeenCalled());
    expect(libs.state.tsCreateArgs[0]).toEqual([
      { type: 'mpegts', isLive: true, url: new URL('/api/ts/1', location.href).href },
      { enableStashBuffer: false, liveBufferLatencyChasing: true },
    ]);
    const ts = libs.state.tsPlayers[0];
    expect(ts.attachMediaElement).toHaveBeenCalledWith(video());
    expect(ts.load).toHaveBeenCalled();
    act(() => ts.handlers.tsError('NetworkError', 'HttpStatusCodeInvalid'));
    expect(screen.getByText('Stream error: NetworkError HttpStatusCodeInvalid')).toBeInTheDocument();
    unmount();
    expect(ts.destroy).toHaveBeenCalled();
  });

  test('devices without MSE live playback get a message', async () => {
    libs.state.mseLive = false;
    render(<VideoPlayer source={src({ type: 'ts' })} />);
    expect(await screen.findByText('This channel needs ffmpeg on the server to play on this device.')).toBeInTheDocument();
    expect(libs.state.tsPlayers).toHaveLength(0);
  });

  test('unmounting before mpegts.js loads does not create a player', async () => {
    const { unmount } = render(<VideoPlayer source={src({ type: 'ts' })} />);
    unmount();
    await new Promise((r) => setTimeout(r, 20));
    expect(libs.state.tsPlayers).toHaveLength(0);
    expect(play).not.toHaveBeenCalled();
  });
});
