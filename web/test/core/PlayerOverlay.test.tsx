import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { type OpenPlayer, usePlayer } from '../../src/components/PlayerOverlay';
import { usePortal } from '../../src/state';
import { offline } from '../../src/offline';
import { makePortal, mockApi, renderWithProviders, reply, type ApiCall } from '../utils';

afterEach(() => vi.useRealTimers());

const play = { sessionId: 's1', url: '/f.mp4', type: 'file', offset: 0, seek: 0 };

function Opener({ opts }: { opts: OpenPlayer[] }) {
  const { open, close } = usePlayer();
  const { pid } = usePortal();
  return (
    <div>
      <span data-testid="pid">{pid}</span>
      {opts.map((o, i) => (
        <button key={i} onClick={() => open(o)}>
          open {i}
        </button>
      ))}
      <button onClick={close}>close all</button>
    </div>
  );
}

async function setup(opts: OpenPlayer[], routes: Record<string, unknown> = {}, portals = [makePortal()]) {
  const calls = mockApi({ 'GET /api/portals': portals, 'POST /api/p/1/play': play, 'PUT /api/p/1/history': { ok: true }, ...routes });
  const utils = renderWithProviders(<Opener opts={opts} />);
  await waitFor(() => expect(screen.getByTestId('pid')).toHaveTextContent(String(portals[0]?.id ?? 0)));
  return { ...utils, calls };
}

const historyPuts = (calls: ApiCall[]) => calls.filter((c) => c.method === 'PUT' && c.path.endsWith('/history'));
const video = () => document.querySelector('video')!;
const timeUpdate = (currentTime: number, duration = 600) => {
  Object.defineProperty(video(), 'currentTime', { configurable: true, writable: true, value: currentTime });
  Object.defineProperty(video(), 'duration', { configurable: true, value: duration });
  fireEvent.timeUpdate(video());
};

test('Fill toggles cropping to the screen and is remembered; the title bar goes idle after 3 s until touched', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.removeItem('lumen.fill');
  await setup([{ title: 'Film', req: { kind: 'vod', id: 'm1' } }]);
  fireEvent.click(screen.getByText('open 0'));
  const overlay = () => document.querySelector('.player-overlay')!;
  const fill = screen.getByRole('button', { name: 'Fill the screen' });
  expect(fill).toHaveAttribute('aria-pressed', 'false');
  fireEvent.click(fill);
  expect(overlay()).toHaveClass('fill');
  expect(localStorage.getItem('lumen.fill')).toBe('1');
  expect(screen.getByRole('button', { name: 'Fit the whole picture' })).toHaveAttribute('aria-pressed', 'true');

  expect(overlay()).not.toHaveClass('idle');
  await act(() => vi.advanceTimersByTimeAsync(3000));
  expect(overlay()).toHaveClass('idle');
  fireEvent.pointerDown(overlay());
  expect(overlay()).not.toHaveClass('idle');

  // Closed and opened again: still filling.
  fireEvent.click(screen.getByLabelText('Back'));
  fireEvent.click(screen.getByText('open 0'));
  expect(overlay()).toHaveClass('fill');
  fireEvent.click(screen.getByRole('button', { name: 'Fit the whole picture' }));
  expect(overlay()).not.toHaveClass('fill');
  expect(localStorage.getItem('lumen.fill')).toBe('0');
  localStorage.removeItem('lumen.fill');
});

test('usePlayer throws outside the provider', () => {
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  function Bare() {
    usePlayer();
    return null;
  }
  expect(() => render(<Bare />)).toThrow('usePlayer outside PlayerProvider');
  err.mockRestore();
});

test('opens a live channel: requests playback, records it in recents, and closes with Back', async () => {
  const live: OpenPlayer = { title: 'BBC One', subtitle: 'News at Six', req: { kind: 'live', id: '7' }, history: { kind: 'live', itemId: '7' } };
  const { calls, client } = await setup([live]);
  client.setQueryData(['history', 1, 'live', ''], []);
  await userEvent.click(screen.getByText('open 0'));
  expect(screen.getByText('BBC One')).toHaveClass('player-title');
  expect(screen.getByText('News at Six')).toHaveClass('player-subtitle');

  await waitFor(() => expect(historyPuts(calls)).toHaveLength(1));
  expect(calls.find((c) => c.path === '/api/p/1/play')?.body).toEqual({ kind: 'live', id: '7' });
  expect(historyPuts(calls)[0].body).toEqual({ kind: 'live', itemId: '7', title: 'BBC One', poster: null, data: null, position: 0, duration: 0 });
  await waitFor(() => expect(client.getQueryState(['history', 1, 'live', ''])?.isInvalidated).toBe(true));
  await waitFor(() => expect(video().getAttribute('src')).toBe('/f.mp4'));

  // Live progress is never saved.
  timeUpdate(100);
  timeUpdate(200);
  expect(historyPuts(calls)).toHaveLength(1);

  await userEvent.click(screen.getByRole('button', { name: 'Back' }));
  expect(document.querySelector('.player-overlay')).toBeNull();
  expect(historyPuts(calls)).toHaveLength(1);
});

test('VOD: throttles resume-position saves and saves again on close', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(new Date('2026-06-01T12:00:00Z'));
  const vod: OpenPlayer = { title: 'Film', req: { kind: 'vod', id: 'm1' }, history: { kind: 'vod', itemId: 'm1', poster: 'p.jpg', data: { y: 2020 } } };
  const { calls } = await setup([vod]);
  fireEvent.click(screen.getByText('open 0'));
  expect(document.querySelector('.player-subtitle')).toBeNull();
  await waitFor(() => expect(video().getAttribute('src')).toBe('/f.mp4'));
  expect(historyPuts(calls)).toHaveLength(0);

  timeUpdate(3);
  expect(historyPuts(calls)).toHaveLength(0);
  timeUpdate(30, 5400);
  await waitFor(() => expect(historyPuts(calls)).toHaveLength(1));
  expect(historyPuts(calls)[0].body).toEqual({ kind: 'vod', itemId: 'm1', title: 'Film', poster: 'p.jpg', data: { y: 2020 }, position: 30, duration: 5400 });

  vi.setSystemTime(Date.now() + 5_000);
  timeUpdate(35, 5400);
  expect(historyPuts(calls)).toHaveLength(1);
  vi.setSystemTime(Date.now() + 10_001);
  timeUpdate(46, 5400);
  await waitFor(() => expect(historyPuts(calls)).toHaveLength(2));

  timeUpdate(50, 5400);
  fireEvent.keyDown(window, { key: 'Enter' });
  expect(document.querySelector('.player-overlay')).not.toBeNull();
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(document.querySelector('.player-overlay')).toBeNull();
  await waitFor(() => expect(historyPuts(calls)).toHaveLength(3));
  expect(historyPuts(calls)[2].body.position).toBe(50);
});

test('closing early does not save, and a failed save is ignored', async () => {
  const ep: OpenPlayer = {
    title: 'S1E1',
    req: { kind: 'episode', seriesKind: 'series', seriesId: 's', cmd: 'c', episode: 1 },
    history: { kind: 'episode', itemId: 's:1' },
  };
  const { calls } = await setup([ep], { 'PUT /api/p/1/history': reply(500, { error: 'db' }) });
  await userEvent.click(screen.getByText('open 0'));
  await waitFor(() => expect(video().getAttribute('src')).toBe('/f.mp4'));
  timeUpdate(4);
  await userEvent.click(screen.getByText('close all'));
  expect(historyPuts(calls)).toHaveLength(0);

  await userEvent.click(screen.getByText('open 0'));
  await waitFor(() => expect(video().getAttribute('src')).toBe('/f.mp4'));
  timeUpdate(20);
  await waitFor(() => expect(historyPuts(calls)).toHaveLength(1));
  await userEvent.click(screen.getByRole('button', { name: 'Back' }));
  await waitFor(() => expect(historyPuts(calls)).toHaveLength(2));
});

test('without history options nothing is saved; play errors are shown', async () => {
  const cu: OpenPlayer = { title: 'Catch-up', req: { kind: 'catchup', channelId: '1', programId: 'p' } };
  const { calls } = await setup([cu], { 'POST /api/p/1/play': reply(502, { error: 'Portal said no' }) });
  await userEvent.click(screen.getByText('open 0'));
  expect((await screen.findByText('Portal said no')).closest('.video-error')).not.toBeNull();
  // "Try again" asks the portal again.
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(calls.filter((c) => c.path === '/api/p/1/play')).toHaveLength(2));
  expect(await screen.findByText('Portal said no')).toBeInTheDocument();
  timeUpdate(60);
  await userEvent.click(screen.getByRole('button', { name: 'Back' }));
  expect(historyPuts(calls)).toHaveLength(0);
});

test('with no active portal, history is not saved', async () => {
  const calls = mockApi({ 'GET /api/portals': [], 'POST /api/p/0/play': play });
  renderWithProviders(<Opener opts={[{ title: 'X', req: { kind: 'live', id: '1' }, history: { kind: 'live', itemId: '1' } }]} />);
  await waitFor(() => expect(calls).toHaveLength(1));
  await userEvent.click(screen.getByText('open 0'));
  await waitFor(() => expect(video().getAttribute('src')).toBe('/f.mp4'));
  expect(historyPuts(calls)).toHaveLength(0);
});

test('switching to another stream ignores the late answer for the previous one', async () => {
  let resolveFirst!: (v: unknown) => void;
  let rejectFirst!: (e: unknown) => void;
  const { calls } = await setup(
    [
      { title: 'A', req: { kind: 'live', id: 'a' } },
      { title: 'B', req: { kind: 'live', id: 'b' } },
      { title: 'C', req: { kind: 'live', id: 'c' } },
    ],
    {
      'POST /api/p/1/play': (c: ApiCall) =>
        c.body.id === 'a'
          ? new Promise((r) => (resolveFirst = r))
          : c.body.id === 'b'
            ? new Promise((_r, j) => (rejectFirst = j))
            : { ...play, url: '/c.mp4' },
    },
  );
  await userEvent.click(screen.getByText('open 0'));
  await waitFor(() => expect(resolveFirst).toBeTypeOf('function'));
  await userEvent.click(screen.getByText('open 1'));
  await waitFor(() => expect(rejectFirst).toBeTypeOf('function'));
  await userEvent.click(screen.getByText('open 2'));
  expect(screen.getByText('C')).toBeInTheDocument();
  await waitFor(() => expect(video().getAttribute('src')).toBe('/c.mp4'));

  await act(async () => {
    resolveFirst({ ...play, url: '/a.mp4' });
    rejectFirst(new Error('late failure'));
  });
  expect(video().getAttribute('src')).toBe('/c.mp4');
  expect(screen.queryByText('late failure')).toBeNull();
  expect(calls.filter((c) => c.path.endsWith('/play'))).toHaveLength(3);
});

test('"Try again" after a playback error asks the portal for a fresh link', async () => {
  const movie: OpenPlayer = { title: 'Film', req: { kind: 'vod', id: 'm1' } };
  const { calls } = await setup([movie]);
  await userEvent.click(screen.getByText('open 0'));
  await waitFor(() => expect(video().getAttribute('src')).toBe('/f.mp4'));
  Object.defineProperty(video(), 'error', { configurable: true, value: { code: 4 } });
  fireEvent.error(video());
  await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(calls.filter((c) => c.path === '/api/p/1/play')).toHaveLength(2));
  delete (video() as any).error;
});

test('a stream that breaks off while playing continues from the same point by itself; twice in a minute → Try again, from there', async () => {
  const movie: OpenPlayer = { title: 'Film', req: { kind: 'vod', id: 'm1', start: 100 } };
  let p = 0;
  const { calls } = await setup([movie], { 'POST /api/p/1/play': () => ({ ...play, sessionId: `s${++p}`, url: `/f${p}.mp4` }) });
  const plays = () => calls.filter((c) => c.method === 'POST' && c.path === '/api/p/1/play').map((c) => (c.body as { start?: number }).start);
  const lose = () => {
    Object.defineProperty(video(), 'error', { configurable: true, value: { code: 2 } });
    fireEvent.error(video());
    delete (video() as any).error;
  };
  await userEvent.click(screen.getByText('open 0'));
  await waitFor(() => expect(video().getAttribute('src')).toBe('/f1.mp4'));
  fireEvent.playing(video());
  timeUpdate(300.6);
  lose(); // e.g. the server restarted: no error, the stream is asked for again from 300
  await waitFor(() => expect(plays()).toEqual([100, 300]));
  await waitFor(() => expect(video().getAttribute('src')).toBe('/f2.mp4'));
  expect(document.querySelector('.video-error')).toBeNull();
  fireEvent.playing(video());
  timeUpdate(310);
  lose(); // again within a minute: shown, with Try again (from 310)
  expect(await screen.findByText('Network error while loading the stream')).toBeInTheDocument();
  expect(plays()).toHaveLength(2);
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(plays()).toEqual([100, 300, 310]));
});

test('downloads play from their file; a device file opened after closing is released', async () => {
  let resolveUrl!: (u: string) => void;
  const url = vi.spyOn(offline, 'url').mockImplementation(() => new Promise((r) => (resolveUrl = r)));
  const revoke = vi.fn();
  vi.stubGlobal('URL', Object.assign(URL, { revokeObjectURL: revoke }));
  const dev: OpenPlayer = { title: 'Saved', req: { kind: 'vod', id: 'm1', start: 0 }, file: { downloadId: 'd1', device: true } };
  const { calls } = await setup([dev]);
  await userEvent.click(screen.getByText('open 0'));
  await userEvent.click(screen.getByRole('button', { name: 'Back' }));
  resolveUrl('blob:late');
  await waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:late'));
  expect(url).toHaveBeenCalledWith('d1');
  expect(calls.some((c) => c.path === '/api/p/1/play')).toBe(false);
  url.mockRestore();
});

test('a server download plays through its signed link (AirPlay receivers have no login cookie)', async () => {
  const srv: OpenPlayer = { title: 'Film', req: { kind: 'vod', id: 'm1', start: 0 }, file: { downloadId: 'a b' } };
  const { calls } = await setup([srv], { 'GET /api/downloads/a%20b/link': { url: '/api/downloads/a%20b/file?exp=1&sig=s' } });
  await userEvent.click(screen.getByText('open 0'));
  await waitFor(() => expect(video().getAttribute('src')).toBe('/api/downloads/a%20b/file?exp=1&sig=s'));
  expect(video()).toHaveAttribute('x-webkit-airplay', 'allow');
  expect(calls.some((c) => c.path === '/api/p/1/play')).toBe(false);
});

describe('Up next', () => {
  const ep = (n: number, next?: () => OpenPlayer | undefined): OpenPlayer => ({
    title: 'Show',
    subtitle: `S1 · E${n}`,
    req: { kind: 'episode', seriesKind: 'series', seriesId: 's9', cmd: `c${n}`, episode: n, seasonId: '1', start: 0 } as OpenPlayer['req'],
    next,
  });

  test('a card near the end; Play now starts the next episode', async () => {
    const { calls } = await setup([ep(1, () => ep(2))]);
    fireEvent.click(screen.getByText('open 0'));
    await waitFor(() => expect(video().getAttribute('src')).toBe('/f.mp4'));
    timeUpdate(500, 1000);
    expect(screen.queryByText('Up next')).toBeNull();
    timeUpdate(975, 1000);
    expect(screen.getByText('Up next')).toBeInTheDocument();
    expect(document.querySelector('.up-next-title')!.textContent).toBe('E2'); // the episode part of "S1 · E2"
    fireEvent.click(screen.getByRole('button', { name: 'Play now' }));
    await waitFor(() => expect(document.querySelector('.player-subtitle')!.textContent).toBe('S1 · E2'));
    await waitFor(() => expect(calls.filter((c) => c.path === '/api/p/1/play').at(-1)!.body).toMatchObject({ episode: 2 }));
  });

  test('when the episode ends, the next one starts after a countdown', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await setup([ep(1, () => ep(2))]);
    fireEvent.click(screen.getByText('open 0'));
    await waitFor(() => expect(video().getAttribute('src')).toBe('/f.mp4'));
    fireEvent.ended(video());
    expect(screen.getByText('Next episode in 5s')).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(screen.getByText('Next episode in 4s')).toBeInTheDocument();
    for (let i = 0; i < 4; i++) await act(() => vi.advanceTimersByTimeAsync(1000));
    await waitFor(() => expect(document.querySelector('.player-subtitle')!.textContent).toBe('S1 · E2'));
  });

  test('hidden with ✕: no card, and no autoplay at the end', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await setup([ep(1, () => ({ ...ep(2), subtitle: undefined, title: 'Bare title' }))]);
    fireEvent.click(screen.getByText('open 0'));
    await waitFor(() => expect(video().getAttribute('src')).toBe('/f.mp4'));
    timeUpdate(990, 1000);
    expect(document.querySelector('.up-next-title')!.textContent).toBe('Bare title');
    fireEvent.click(screen.getByLabelText('Hide up next'));
    timeUpdate(995, 1000);
    fireEvent.ended(video());
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(screen.queryByText(/Next episode in/)).toBeNull();
    expect(document.querySelector('.player-subtitle')!.textContent).toBe('S1 · E1');
  });

  test('nothing for short videos, the last episode, or an ending without a next one', async () => {
    await setup([ep(1, () => ep(2)), ep(3, () => undefined), ep(4)]);
    fireEvent.click(screen.getByText('open 0'));
    await waitFor(() => expect(video().getAttribute('src')).toBe('/f.mp4'));
    timeUpdate(100, 110); // a 2-minute clip
    expect(screen.queryByText('Up next')).toBeNull();
    for (const i of [1, 2]) {
      fireEvent.click(screen.getByText(`open ${i}`));
      timeUpdate(995, 1000);
      fireEvent.ended(video());
      expect(screen.queryByRole('status')).toBeNull();
    }
  });
});

describe('Skip intro', () => {
  const ep = (seriesId: string): OpenPlayer => ({
    title: 'Show',
    req: { kind: 'episode', seriesKind: 'series', seriesId, cmd: 'c', episode: 1, seasonId: '1' } as OpenPlayer['req'],
  });
  afterEach(() => localStorage.clear());

  test('learnt from a forward skip early in an episode, then offered in the others', async () => {
    await setup([ep('a'), ep('a')]);
    fireEvent.click(screen.getByText('open 0'));
    await waitFor(() => expect(video().getAttribute('src')).toBe('/f.mp4'));
    timeUpdate(0);
    timeUpdate(400); // the resume seek from 0 is not an intro skip
    expect(localStorage.getItem('lumen.intro.a')).toBeNull();
    timeUpdate(30);
    timeUpdate(31);
    timeUpdate(95); // skipped from 0:31 to 1:35
    expect(JSON.parse(localStorage.getItem('lumen.intro.a')!)).toEqual({ from: 21, to: 95 });

    // Another episode of the show: offered between 0:21 and 1:32.
    fireEvent.click(screen.getByText('close all'));
    fireEvent.click(screen.getByText('open 1'));
    await waitFor(() => expect(video().getAttribute('src')).toBe('/f.mp4'));
    timeUpdate(10);
    expect(screen.queryByText('Skip intro')).toBeNull();
    timeUpdate(25);
    fireEvent.click(screen.getByText('Skip intro'));
    expect(video().currentTime).toBe(95);
    expect(screen.queryByText('Skip intro')).toBeNull();
    timeUpdate(95); // our own jump isn't learnt again
    expect(JSON.parse(localStorage.getItem('lumen.intro.a')!)).toEqual({ from: 21, to: 95 });
    timeUpdate(93);
    expect(screen.queryByText('Skip intro')).toBeNull(); // too close to the end of the intro
  });

  test('big jumps later in an episode, and movies, teach nothing', async () => {
    await setup([ep('b'), { title: 'Film', req: { kind: 'vod', id: 'm1' } }]);
    fireEvent.click(screen.getByText('open 0'));
    await waitFor(() => expect(video().getAttribute('src')).toBe('/f.mp4'));
    timeUpdate(400);
    timeUpdate(500);
    timeUpdate(299);
    timeUpdate(700); // lands past 10 minutes
    timeUpdate(10);
    timeUpdate(20); // small step
    expect(localStorage.getItem('lumen.intro.b')).toBeNull();
    fireEvent.click(screen.getByText('open 1'));
    timeUpdate(5);
    timeUpdate(90);
    expect(Object.keys(localStorage).filter((k) => k.startsWith('lumen.intro'))).toEqual([]);
  });
});

describe('live captions (CC)', () => {
  afterEach(() => localStorage.clear());

  test('the CC button turns captions on (remembered) for the stream playing, from where it is: no restart; captions show over the video', async () => {
    let n = 0;
    const { calls } = await setup([{ title: 'Film', req: { kind: 'vod', id: 'm1' } }], {
      'GET /api/captions': { available: true },
      'POST /api/captions': () => ({ id: `j${++n}` }),
      'GET /api/captions/j1': { status: 'running', error: null, from: 42, at: 72, cues: [{ start: 42, end: 72, text: 'Hello Tulsa' }] },
      'DELETE /api/captions/j1': { ok: true },
    });
    const captionStarts = () => calls.filter((c) => c.method === 'POST' && c.path === '/api/captions').map((c) => c.body);
    fireEvent.click(screen.getByText('open 0'));
    const cc = await screen.findByRole('button', { name: 'Turn live captions on' });
    await waitFor(() => expect(video().getAttribute('src')).toBe('/f.mp4'));
    Object.defineProperty(video(), 'readyState', { configurable: true, value: 4 }); // playing
    timeUpdate(42.5);
    fireEvent.click(cc);
    expect(localStorage.getItem('lumen.captions')).toBe('1');
    expect(screen.getByRole('button', { name: 'Turn live captions off' })).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(captionStarts()).toEqual([{ sessionId: 's1', from: 42.5 }]));
    expect(await screen.findByText('Captions starting…')).toBeInTheDocument();
    await waitFor(() => expect(calls.some((c) => c.path === '/api/captions/j1' && c.method === 'GET')).toBe(true), { timeout: 4000 });
    timeUpdate(45);
    expect(await screen.findByText('Hello Tulsa')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Turn live captions off' }));
    expect(localStorage.getItem('lumen.captions')).toBe('0');
    expect(screen.queryByText('Hello Tulsa')).toBeNull();
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE')).toBe(true));
    // The stream itself was never asked for again.
    expect(calls.filter((c) => c.method === 'POST' && c.path === '/api/p/1/play')).toHaveLength(1);
    delete (video() as any).readyState;
  });

  test('with CC already on, captions start where the stream will start (its resume point), not at 0', async () => {
    localStorage.setItem('lumen.captions', '1');
    const { calls } = await setup([{ title: 'Film', req: { kind: 'vod', id: 'm1', start: 30 } }], {
      'POST /api/p/1/play': { sessionId: 's1', url: '/stream/s1/index.m3u8', type: 'hls', offset: 0, seek: 30 },
      'GET /api/captions': { available: true },
      'POST /api/captions': { id: 'j1' },
      'GET /api/captions/j1': { status: 'running', error: null, from: 30, at: 30, cues: [] },
    });
    fireEvent.click(screen.getByText('open 0'));
    await waitFor(() => expect(calls.find((c) => c.method === 'POST' && c.path === '/api/captions')?.body).toEqual({ sessionId: 's1', from: 30 }));
    expect(calls.filter((c) => c.method === 'POST' && c.path === '/api/p/1/play').map((c) => c.body)).toEqual([{ kind: 'vod', id: 'm1', start: 30 }]);
  });

  test('captions finding the play session gone (server restarted): the stream is asked for again from where it is', async () => {
    let p = 0;
    const { calls } = await setup([{ title: 'Film', req: { kind: 'vod', id: 'm1' } }], {
      'POST /api/p/1/play': () => ({ ...play, sessionId: `s${++p}`, url: `/f${p}.mp4` }),
      'GET /api/captions': { available: true },
      'POST /api/captions': (c: ApiCall) => ((c.body as { sessionId: string }).sessionId === 's1' ? reply(410, { error: 'Stream session expired' }) : { id: 'j2' }),
      'GET /api/captions/j2': { status: 'running', error: null, from: 0, at: 0, cues: [] },
    });
    fireEvent.click(screen.getByText('open 0'));
    await waitFor(() => expect(video().getAttribute('src')).toBe('/f1.mp4'));
    Object.defineProperty(video(), 'readyState', { configurable: true, value: 4 });
    timeUpdate(120.4);
    fireEvent.click(await screen.findByRole('button', { name: 'Turn live captions on' })); // s1 is gone
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST' && c.path === '/api/p/1/play').map((c) => (c.body as { start?: number }).start)).toEqual([undefined, 120]));
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST' && c.path === '/api/captions').map((c) => (c.body as { sessionId: string }).sessionId)).toEqual(['s1', 's2']));
    delete (video() as any).readyState;
  });

  test('downloads are captioned from their file; no CC for live TV or when the server has no captions', async () => {
    localStorage.setItem('lumen.captions', '1');
    const { calls } = await setup(
      [
        { title: 'Saved', req: { kind: 'vod', id: 'm1' }, file: { downloadId: 'd9' } },
        { title: 'News', req: { kind: 'live', id: 'c1' } },
      ],
      { 'GET /api/captions': { available: true }, 'POST /api/captions': { id: 'j1' }, 'GET /api/captions/j1': { status: 'running', error: null, from: 0, at: 0, cues: [] } },
    );
    fireEvent.click(screen.getByText('open 0'));
    await waitFor(() => expect(calls.find((c) => c.method === 'POST' && c.path === '/api/captions')?.body).toEqual({ downloadId: 'd9', from: 0 }));
    fireEvent.click(screen.getByText('open 1'));
    await waitFor(() => expect(document.querySelector('.player-title')!.textContent).toBe('News'));
    expect(screen.queryByRole('button', { name: /live captions/ })).toBeNull();
  });

  test('hidden when the server has no captions', async () => {
    await setup([{ title: 'Film', req: { kind: 'vod', id: 'm1' } }], { 'GET /api/captions': { available: false } });
    fireEvent.click(screen.getByText('open 0'));
    await waitFor(() => expect(video().getAttribute('src')).toBe('/f.mp4'));
    expect(screen.queryByRole('button', { name: /live captions/ })).toBeNull();
  });
});

describe('start over', () => {
  test('a stream from the start (or a file) seeks back to 0 and plays; no new request; not for live TV', async () => {
    const { calls } = await setup([{ title: 'Film', req: { kind: 'vod', id: 'm1' } }, { title: 'News', req: { kind: 'live', id: 'c1' } }]);
    fireEvent.click(screen.getByText('open 0'));
    await waitFor(() => expect(video().getAttribute('src')).toBe('/f.mp4'));
    timeUpdate(300);
    const play = vi.spyOn(video(), 'play').mockRejectedValueOnce(new Error('not allowed')); // refused autoplay is fine
    fireEvent.click(screen.getByRole('button', { name: 'Play from the beginning' }));
    expect(video().currentTime).toBe(0);
    expect(play).toHaveBeenCalled();
    expect(calls.filter((c) => c.method === 'POST' && c.path === '/api/p/1/play')).toHaveLength(1);

    fireEvent.click(screen.getByText('open 1'));
    await waitFor(() => expect(document.querySelector('.player-title')!.textContent).toBe('News'));
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST' && c.path === '/api/p/1/play')).toHaveLength(2));
    expect(screen.queryByRole('button', { name: 'Play from the beginning' })).toBeNull();
  });

  test('a stream converted from a later point is asked for again from 0', async () => {
    let p = 0;
    const { calls } = await setup([{ title: 'Film', req: { kind: 'episode', seriesKind: 'series', seriesId: 'sr1', cmd: 'c', episode: 2, start: 600 } }], {
      'POST /api/p/1/play': () => ({ sessionId: `s${++p}`, url: `/stream/s${p}/index.m3u8`, type: 'hls', offset: p === 1 ? 600 : 0, seek: 0 }),
    });
    const plays = () => calls.filter((c) => c.method === 'POST' && c.path === '/api/p/1/play').map((c) => c.body as { start?: number });
    fireEvent.click(screen.getByText('open 0'));
    fireEvent.click(await screen.findByRole('button', { name: 'Play from the beginning' }));
    await waitFor(() => expect(plays().map((b) => b.start)).toEqual([600, 0]));
  });
});

describe('audio & subtitles', () => {
  /** An EventTarget that looks like Safari's AudioTrackList / TextTrackList. */
  function fakeList<T extends object>(items: T[]) {
    const l = new EventTarget() as EventTarget & { length: number; add: (t: T) => void } & Record<number, T>;
    const sync = () => {
      items.forEach((t, i) => (l[i] = t));
      l.length = items.length;
    };
    sync();
    l.add = (t: T) => {
      items.push(t);
      sync();
      l.dispatchEvent(new Event('addtrack'));
    };
    return l;
  }
  const menuButton = () => screen.queryByRole('button', { name: 'Audio and subtitles' });
  const options = (section: string) =>
    [...document.querySelectorAll('.track-menu section')]
      .find((s) => s.querySelector('h3')!.textContent === section)!
      .querySelectorAll('button');
  const labels = (section: string) => [...options(section)].map((b) => `${b.textContent}${b.getAttribute('aria-pressed') === 'true' ? ' ✓' : ''}`);

  test('native tracks: the preferred language is enabled; audio and subtitles can be switched', async () => {
    await setup([{ title: 'Film', req: { kind: 'vod', id: 'm1' } }], { 'GET /api/status': { ffmpeg: true, settings: { audioLanguage: 'eng' } } });
    fireEvent.click(screen.getByText('open 0'));
    const fr = { label: '', language: 'fr', enabled: true };
    const en = { label: '', language: 'en', enabled: false };
    const audio = fakeList([fr, en]);
    const subEn = { kind: 'subtitles', label: '', language: 'en', mode: 'disabled' };
    const text = fakeList<Record<string, string>>([subEn, { kind: 'metadata', label: 'id3', language: '', mode: 'hidden' }]);
    Object.defineProperty(video(), 'audioTracks', { configurable: true, value: audio });
    Object.defineProperty(video(), 'textTracks', { configurable: true, value: text });
    await waitFor(() => expect(en.enabled).toBe(true));
    expect(fr.enabled).toBe(false);
    act(() => audio.dispatchEvent(new Event('change'))); // already on the preferred track: unchanged
    expect([fr.enabled, en.enabled]).toEqual([false, true]);

    fireEvent.click(menuButton()!);
    expect(menuButton()).toHaveAttribute('aria-expanded', 'true');
    expect(labels('Audio')).toEqual(['French', 'English ✓']);
    expect(labels('Subtitles')).toEqual(['Off ✓', 'English']);
    fireEvent.click(options('Subtitles')[1]);
    expect(subEn.mode).toBe('showing');
    expect(document.querySelector('.track-menu')).toBeNull();

    fireEvent.click(menuButton()!);
    expect(labels('Subtitles')).toEqual(['Off', 'English ✓']);
    fireEvent.click(options('Audio')[0]);
    expect([fr.enabled, en.enabled]).toEqual([true, false]);
    // Chosen by hand: tracks appearing later don't bring the preference back.
    act(() => audio.add({ label: 'Director', language: '', enabled: false }));
    expect(fr.enabled).toBe(true);
    fireEvent.click(menuButton()!);
    expect(labels('Audio')).toEqual(['French ✓', 'English', 'Director']);
    fireEvent.click(options('Subtitles')[0]);
    expect(subEn.mode).toBe('disabled');
    fireEvent.click(menuButton()!);
    fireEvent.click(menuButton()!); // closes again
    expect(document.querySelector('.track-menu')).toBeNull();
  });

  test('native tracks without labels or languages, and only subtitles', async () => {
    await setup([{ title: 'Film', req: { kind: 'vod', id: 'm1' } }], { 'GET /api/status': { ffmpeg: true, settings: { audioLanguage: 'ger' } } });
    fireEvent.click(screen.getByText('open 0'));
    const a = { label: '', language: '', enabled: true };
    Object.defineProperty(video(), 'audioTracks', { configurable: true, value: fakeList([a]) });
    Object.defineProperty(video(), 'textTracks', { configurable: true, value: fakeList([{ kind: 'captions', label: '', language: '', mode: 'disabled' }]) });
    await waitFor(() => expect(menuButton()).not.toBeNull());
    fireEvent.click(menuButton()!);
    expect(document.querySelectorAll('.track-menu h3')).toHaveLength(1); // one audio track: no Audio section
    expect(labels('Subtitles')).toEqual(['Off ✓', 'Subtitles 1']);
    expect(a.enabled).toBe(true); // no German track: left alone
  });

  test('a server-converted stream lists its tracks; picking another restarts it there', async () => {
    let n = 0;
    const { calls } = await setup([{ title: 'Film', req: { kind: 'vod', id: 'm1' } }, { title: 'News', req: { kind: 'live', id: 'c1' } }], {
      'POST /api/p/1/play': () => ({ sessionId: `s${++n}`, url: `/stream/s${n}/index.m3u8`, type: 'hls', offset: 0, seek: 0 }),
      'GET /api/streams/s1/tracks': {
        native: false,
        selected: 0,
        audio: [
          { index: 0, language: 'fre', title: null, codec: 'ac3', channels: '5.1(side)' },
          { index: 1, language: 'eng', title: null, codec: 'aac', channels: 'stereo' },
        ],
      },
      'GET /api/streams/s2/tracks': { native: false, selected: 1, audio: [{ index: 0, language: 'fre', title: null, codec: 'ac3', channels: null }, { index: 1, language: 'eng', title: null, codec: 'aac', channels: null }] },
      'GET /api/streams/s3/tracks': { native: false, selected: 0, audio: [{ index: 0, language: 'fre', title: null, codec: 'ac3', channels: null }, { index: 1, language: null, title: null, codec: 'aac', channels: null }] },
      'GET /api/streams/s4/tracks': { native: false, selected: 1, audio: [] },
    });
    const plays = () => calls.filter((c) => c.method === 'POST' && c.path === '/api/p/1/play').map((c) => c.body);
    fireEvent.click(screen.getByText('open 0'));
    await waitFor(() => expect(menuButton()).not.toBeNull());
    timeUpdate(42.7);
    fireEvent.click(menuButton()!);
    expect(labels('Audio')).toEqual(['French · 5.1 ✓', 'English · stereo']);
    fireEvent.click(options('Audio')[0]); // already playing: nothing happens
    expect(plays()).toHaveLength(1);
    fireEvent.click(menuButton()!);
    fireEvent.click(options('Audio')[1]);
    await waitFor(() => expect(plays()).toEqual([{ kind: 'vod', id: 'm1' }, { kind: 'vod', id: 'm1', audio: 1, start: 42 }]));
    await waitFor(() => expect(video().getAttribute('src') ?? document.querySelector('.player-stage')).toBeTruthy());
    await waitFor(() => expect(calls.some((c) => c.path === '/api/streams/s2/tracks')).toBe(true));

    // Live TV: no start position.
    fireEvent.click(screen.getByText('open 1'));
    await waitFor(() => expect(calls.some((c) => c.path === '/api/streams/s3/tracks')).toBe(true));
    await waitFor(() => expect(menuButton()).not.toBeNull());
    fireEvent.click(menuButton()!);
    expect(labels('Audio')).toEqual(['French ✓', 'Track 2']);
    fireEvent.click(options('Audio')[1]);
    await waitFor(() => expect(plays().at(-1)).toEqual({ kind: 'live', id: 'c1', audio: 1 }));
    await waitFor(() => expect(calls.some((c) => c.path === '/api/streams/s4/tracks')).toBe(true));
    expect(menuButton()).toBeNull(); // no tracks listed
  });

  test('no menu for native-only answers, failed lookups, or a stream closed before the answer', async () => {
    let n = 0;
    let release!: () => void;
    const { calls } = await setup([{ title: 'A', req: { kind: 'vod', id: 'm1' } }, { title: 'B', req: { kind: 'vod', id: 'm2' } }], {
      'POST /api/p/1/play': () => ({ sessionId: `s${++n}`, url: `/stream/s${n}/index.m3u8`, type: 'hls', offset: 0, seek: 0 }),
      'GET /api/streams/s1/tracks': () => new Promise((r) => (release = () => r({ native: false, selected: 0, audio: [{ index: 0 }, { index: 1 }] }))),
      'GET /api/streams/s2/tracks': reply(410, { error: 'Stream ended' }),
    });
    fireEvent.click(screen.getByText('open 0'));
    await waitFor(() => expect(calls.some((c) => c.path === '/api/streams/s1/tracks')).toBe(true));
    fireEvent.click(screen.getByText('open 1'));
    await waitFor(() => expect(calls.some((c) => c.path === '/api/streams/s2/tracks')).toBe(true));
    release();
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(menuButton()).toBeNull();
  });
});
