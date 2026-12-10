import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import { type OpenPlayer, usePlayer } from '../../src/components/PlayerOverlay';
import { usePortal } from '../../src/state';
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
  expect(await screen.findByText('Portal said no')).toHaveClass('video-error');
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
