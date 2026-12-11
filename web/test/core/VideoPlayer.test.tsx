import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createRef, type RefObject } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { playerTiming, VideoPlayer } from '../../src/components/VideoPlayer';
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
    // A seek is reported when it starts (a reload while it loads continues from there, not from before it).
    setMedia(video(), { currentTime: 90 });
    fireEvent.seeking(video());
    expect(onTime).toHaveBeenLastCalledWith(190, 0);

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

describe('a stream that stops loading', () => {
  const stall = () => act(() => vi.advanceTimersByTimeAsync(playerTiming.stallMs));
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => vi.useRealTimers());

  test('spinning that long before it started: an error with Try again', async () => {
    const onRetry = vi.fn();
    const onLost = vi.fn(() => true);
    render(<VideoPlayer source={src({ type: 'file' })} onRetry={onRetry} onLost={onLost} />);
    await waitFor(() => expect(play).toHaveBeenCalled());
    await act(() => vi.advanceTimersByTimeAsync(playerTiming.stallMs - 1000));
    expect(spinner()).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(screen.getByText('The stream is taking too long to start. The provider may be busy.')).toBeInTheDocument();
    expect(spinner()).toBeNull();
    expect(onLost).not.toHaveBeenCalled(); // it never played: nothing to carry on from
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  test('after it played: the caller reloads it (onLost); without one, or when it declines, the error shows', async () => {
    const fetchMock = vi.fn(async () => new Response('{"ok":true}', { status: 200 })); // the session is still there
    vi.stubGlobal('fetch', fetchMock);
    let reload = true;
    const onLost = vi.fn(() => reload);
    const { rerender } = render(<VideoPlayer source={src({ type: 'file' })} onLost={onLost} />);
    await waitFor(() => expect(play).toHaveBeenCalled());
    fireEvent.playing(video());
    fireEvent.waiting(video());
    await stall();
    await waitFor(() => expect(onLost).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith('/api/streams/s');
    expect(document.querySelector('.video-error')).toBeNull();
    expect(spinner()).toBeNull();

    // A media error after playing goes the same way.
    fireEvent.waiting(video());
    reload = false;
    setMedia(video(), { error: { code: 2 } });
    fireEvent.error(video());
    await waitFor(() => expect(onLost).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Network error while loading the stream')).toBeInTheDocument();
    setMedia(video(), { error: null });

    rerender(<VideoPlayer source={src({ type: 'file', url: '/b.mp4' })} />);
    await waitFor(() => expect(video().getAttribute('src')).toBe('/b.mp4'));
    fireEvent.playing(video());
    fireEvent.waiting(video());
    await stall();
    expect(await screen.findByText('The stream stopped loading.')).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  test('paused is not stuck: pausing, or data arriving while paused, clears the spinner', async () => {
    const onLost = vi.fn(() => true);
    render(<VideoPlayer source={src({ type: 'file' })} onLost={onLost} />);
    await waitFor(() => expect(play).toHaveBeenCalled());
    fireEvent.playing(video());
    fireEvent.waiting(video());
    fireEvent.pause(video());
    expect(spinner()).toBeNull();
    fireEvent.waiting(video()); // e.g. a seek while paused
    setMedia(video(), { paused: false });
    fireEvent.canPlay(video()); // playing: 'playing' follows, the spinner stays until then
    expect(spinner()).toBeInTheDocument();
    setMedia(video(), { paused: true });
    fireEvent.canPlay(video());
    expect(spinner()).toBeNull();
    await stall();
    expect(onLost).not.toHaveBeenCalled();
    expect(document.querySelector('.video-error')).toBeNull();
    delete (video() as any).paused;
  });
});

describe('its stream session gone (server restarted) or replaced (a stream started elsewhere)', () => {
  const REPLACED = 'Another stream started on this portal (the provider allows one at a time).';
  let answer: () => Promise<Response>;
  const fetchMock = vi.fn((_url: string) => answer());
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const status = (n: number) => () => Promise.resolve(new Response('{}', { status: n }));
  async function playing(over: Partial<PlayResult> = {}, onLost = vi.fn(() => true), onRetry = vi.fn()) {
    const r = render(<VideoPlayer source={src({ type: 'file', ...over })} onLost={onLost} onRetry={onRetry} />);
    await waitFor(() => expect(play).toHaveBeenCalled());
    fireEvent.playing(video());
    return { ...r, onLost, onRetry };
  }

  test('waiting after it played: the server is asked after checkMs; gone → reloaded from here at once', async () => {
    answer = status(410);
    const { onLost } = await playing();
    fireEvent.waiting(video());
    await act(() => vi.advanceTimersByTimeAsync(playerTiming.checkMs - 100));
    expect(fetchMock).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(fetchMock).toHaveBeenCalledWith('/api/streams/s');
    await waitFor(() => expect(onLost).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledTimes(1); // the answer is used as it is
    expect(spinner()).toBeNull();
    expect(document.querySelector('.video-error')).toBeNull();
  });

  test('replaced: it says so and does not take the stream back; Try again does, on purpose', async () => {
    answer = status(409);
    const { onLost, onRetry } = await playing();
    fireEvent.waiting(video());
    await act(() => vi.advanceTimersByTimeAsync(playerTiming.checkMs));
    expect(await screen.findByText(REPLACED)).toBeInTheDocument();
    expect(onLost).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  test('a media error once replaced (Safari reports the 409s that way): the message, not a reload', async () => {
    answer = status(409);
    const { onLost } = await playing();
    setMedia(video(), { error: { code: 2 } });
    fireEvent.error(video());
    expect(await screen.findByText(REPLACED)).toBeInTheDocument();
    expect(onLost).not.toHaveBeenCalled();
    setMedia(video(), { error: null });
  });

  test('still there, or no answer: it keeps waiting until the limit, then reloads', async () => {
    answer = status(200);
    const { onLost } = await playing();
    fireEvent.waiting(video());
    await act(() => vi.advanceTimersByTimeAsync(playerTiming.checkMs + 100));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(spinner()).toBeInTheDocument();
    answer = () => Promise.reject(new TypeError('Failed to fetch'));
    fireEvent.waiting(video()); // waiting again: asked again
    await act(() => vi.advanceTimersByTimeAsync(playerTiming.checkMs + 100));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onLost).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(playerTiming.stallMs));
    await waitFor(() => expect(onLost).toHaveBeenCalledTimes(1));
  });

  test('a download (no session) and waiting before it played: nothing to ask', async () => {
    const { onLost } = await playing({ sessionId: '' });
    fireEvent.waiting(video());
    await act(() => vi.advanceTimersByTimeAsync(playerTiming.stallMs));
    await waitFor(() => expect(onLost).toHaveBeenCalledTimes(1));
    expect(fetchMock).not.toHaveBeenCalled();
    cleanup();
    render(<VideoPlayer source={src({ type: 'file' })} />);
    fireEvent.waiting(video());
    await act(() => vi.advanceTimersByTimeAsync(playerTiming.checkMs));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('an answer arriving after the player moved on is ignored', async () => {
    let resolve!: (r: Response) => void;
    answer = () => new Promise((r) => (resolve = r));
    const first = await playing();
    fireEvent.waiting(video());
    await act(() => vi.advanceTimersByTimeAsync(playerTiming.checkMs));
    first.unmount();
    resolve(new Response('{}', { status: 410 }));
    const second = await playing();
    setMedia(video(), { error: { code: 2 } }); // a reload decision waiting for its answer
    fireEvent.error(video());
    second.unmount();
    resolve(new Response('{}', { status: 410 }));
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(first.onLost).not.toHaveBeenCalled();
    expect(second.onLost).not.toHaveBeenCalled();
  });

  test('hls.js: a 410 or 409 for a segment or playlist decides at once (no retries)', async () => {
    const onLost = vi.fn(() => true);
    render(<VideoPlayer source={src()} onLost={onLost} />);
    await waitFor(() => expect(libs.state.hlsInstances).toHaveLength(1));
    const hls = libs.state.hlsInstances[0];
    hls.handlers.hlsError('hlsError', { fatal: false, type: 'networkError', details: 'manifestLoadError', response: { code: 409 } });
    expect(await screen.findByText(REPLACED)).toBeInTheDocument(); // before it played
    cleanup();
    render(<VideoPlayer source={src()} onLost={onLost} />);
    await waitFor(() => expect(libs.state.hlsInstances).toHaveLength(2));
    libs.state.hlsInstances[1].handlers.hlsError('hlsError', { fatal: false, type: 'networkError', details: 'manifestLoadError', response: { code: 410 } });
    expect(await screen.findByText('The stream stopped loading.')).toBeInTheDocument();
    cleanup();
    render(<VideoPlayer source={src()} onLost={onLost} />);
    await waitFor(() => expect(libs.state.hlsInstances).toHaveLength(3));
    fireEvent.playing(video());
    libs.state.hlsInstances[2].handlers.hlsError('hlsError', { fatal: false, type: 'networkError', details: 'fragLoadError', response: { code: 410 } });
    await waitFor(() => expect(onLost).toHaveBeenCalledTimes(1));
    expect(fetchMock).not.toHaveBeenCalled();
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

  test('browsers with their own HLS other than Apple\'s (Chrome) use hls.js; without MSE, their own after all', async () => {
    const vendor = vi.spyOn(navigator, 'vendor', 'get').mockReturnValue('Google Inc.');
    canPlayType.mockReturnValue('maybe');
    const { unmount } = render(<VideoPlayer source={src()} />);
    await waitFor(() => expect(libs.state.hlsInstances).toHaveLength(1));
    expect(video().getAttribute('src')).toBeNull();
    unmount();
    libs.state.hlsSupported = false;
    render(<VideoPlayer source={src()} />);
    await waitFor(() => expect(video().getAttribute('src')).toBe('/stream/1.m3u8'));
    expect(libs.state.hlsInstances).toHaveLength(1);
    canPlayType.mockImplementation(() => '');
    vendor.mockRestore();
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
