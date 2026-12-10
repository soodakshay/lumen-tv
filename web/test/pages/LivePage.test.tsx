import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { LivePage } from '../../src/pages/LivePage';
import type { Channel, Program } from '../../src/types';
import { makeChannel, makePortal, mockApi, renderWithProviders, reply, type ApiCall } from '../utils';

const source = { sessionId: 's1', url: '/stream/1.mp4', type: 'file', offset: 0, seek: 0 };
const now = () => Math.floor(Date.now() / 1000);

function deferred<T = unknown>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const channels = [makeChannel(0), makeChannel(1), makeChannel(2)];

function baseRoutes(over: Record<string, unknown> = {}) {
  return {
    'GET /api/portals': [makePortal()],
    'GET /api/p/1/live/categories': [
      { id: '7', title: 'News', hidden: 0, censored: 0, count: 3 },
      { id: '8', title: 'Hidden one', hidden: 1, censored: 0, count: 1 },
    ],
    'GET /api/p/1/live/channels': (c: ApiCall) => (c.url.searchParams.get('category') === 'all' ? channels : []),
    'GET /api/p/1/favorites': [],
    'GET /api/p/1/live/channels/100/epg': [],
    'GET /api/p/1/live/channels/101/epg': [],
    'GET /api/p/1/live/channels/102/epg': [],
    'POST /api/p/1/play': source,
    'PUT /api/p/1/history': { ok: true },
    'PUT /api/p/1/favorites': { ok: true },
    ...over,
  };
}

const plays = (calls: ApiCall[]) => calls.filter((c) => c.method === 'POST' && c.path === '/api/p/1/play').map((c) => c.body.id);

describe('LivePage', () => {
  test('lists groups and channels, plays a channel, saves history and shows now/next', async () => {
    const t = now();
    const epg: Program[] = [
      { start: t - 7200, stop: t - 3600, title: 'Old', descr: null, program_id: null },
      { start: t - 600, stop: t + 600, title: 'Current news', descr: 'Headlines', program_id: null },
      { start: t + 600, stop: t + 1200, title: 'Weather', descr: null, program_id: null },
      { start: t + 1200, stop: t + 1800, title: 'Sport', descr: null, program_id: null },
    ];
    const calls = mockApi(baseRoutes({ 'GET /api/p/1/live/channels/100/epg': epg }));
    renderWithProviders(<LivePage />);

    expect(await screen.findByText('News')).toBeInTheDocument();
    expect(screen.queryByText('Hidden one')).not.toBeInTheDocument();
    expect(screen.getByText('Pick a channel')).toBeInTheDocument();
    const row = (await screen.findByText('Channel 1')).closest('.ch-row')!;
    expect(calls.find((c) => c.path === '/api/p/1/live/channels')!.url.searchParams.get('category')).toBe('all');

    fireEvent.click(row);
    await waitFor(() => expect(plays(calls)).toEqual(['100']));
    expect(calls.find((c) => c.path === '/api/p/1/play')!.body).toEqual({ kind: 'live', id: '100' });
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PUT' && c.path === '/api/p/1/history')?.body).toEqual({
        kind: 'live',
        itemId: '100',
        title: 'Channel 1',
        poster: null,
      }),
    );
    // History save refreshes the "recent" group query (not loaded yet, so no refetch), and stores the last channel.
    expect(JSON.parse(localStorage.getItem('lumen.live.last.1')!).id).toBe('100');
    expect(document.querySelector('video')!.getAttribute('src')).toBe('/stream/1.mp4');
    expect(screen.queryByText('Pick a channel')).not.toBeInTheDocument();

    const nn = document.querySelector('.now-next') as HTMLElement;
    expect(await within(nn).findByText('Current news')).toBeInTheDocument();
    expect(within(nn).getByText('1 · Channel 1')).toBeInTheDocument();
    expect(within(nn).getByText('Headlines')).toBeInTheDocument();
    expect(within(nn).getByText('Weather')).toBeInTheDocument();
    expect(within(nn).getByText('Sport')).toBeInTheDocument();
    expect(within(nn).queryByText('Old')).not.toBeInTheDocument();
  });

  test('resumes the last channel from localStorage and handles missing guide data', async () => {
    const last: Channel = makeChannel(5, { id: 'x/1', number: null, name: 'Saved' });
    localStorage.setItem('lumen.live.last.1', JSON.stringify(last));
    const epg = deferred();
    const calls = mockApi(baseRoutes({ 'GET /api/p/1/live/channels/x%2F1/epg': () => epg.promise }));
    renderWithProviders(<LivePage />);

    const nn = await waitFor(() => {
      const el = document.querySelector('.now-next') as HTMLElement | null;
      if (!el) throw new Error('no now-next yet');
      return el;
    });
    expect(within(nn).getByText('Saved')).toBeInTheDocument();
    expect(within(nn).getByText('Loading guide…')).toBeInTheDocument();
    epg.resolve([{ start: now() + 60, stop: now() + 120, title: 'Later', descr: null, program_id: null }]);
    // Only a future program: it is "current" in the list sense, with no next items.
    expect(await within(nn).findByText('Later')).toBeInTheDocument();
    expect(nn.querySelector('.nn-list')).toBeNull();
    expect(nn.querySelector('.nn-descr')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Resume Saved' }));
    await waitFor(() => expect(plays(calls)).toEqual(['x/1']));
  });

  test('shows "no program information" when the guide is empty', async () => {
    localStorage.setItem('lumen.live.last.1', JSON.stringify(makeChannel(0)));
    mockApi(baseRoutes());
    renderWithProviders(<LivePage />);
    expect(await screen.findByText('No program information')).toBeInTheDocument();
  });

  test('empty states per group, spinner while loading, and zapping an empty list does nothing', async () => {
    const pending = deferred();
    const calls = mockApi(
      baseRoutes({
        'GET /api/p/1/live/channels': (c: ApiCall) => (c.url.searchParams.get('category') === 'all' ? pending.promise : []),
      }),
    );
    renderWithProviders(<LivePage />);
    await screen.findByText('News');
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Favorites'));
    expect(await screen.findByText('Tap ☆ on a channel to add it here.')).toBeInTheDocument();
    expect(localStorage.getItem('lumen.live.cat.1')).toBe('"fav"');
    fireEvent.click(screen.getByText('Recent'));
    expect(await screen.findByText('Channels you watch show up here.')).toBeInTheDocument();
    fireEvent.click(screen.getByText('News'));
    expect(await screen.findByText('No channels in this group.')).toBeInTheDocument();
    expect(calls.filter((c) => c.path === '/api/p/1/live/channels').map((c) => c.url.searchParams.get('category'))).toEqual([
      'all',
      'fav',
      'recent',
      '7',
    ]);

    fireEvent.click(screen.getByLabelText('Next channel'));
    fireEvent.keyDown(window, { key: 'PageDown' });
    expect(plays(calls)).toEqual([]);
    pending.resolve([]);
  });

  test('zaps with buttons and keys, wrapping around, and ignores keys typed in inputs', async () => {
    const calls = mockApi(baseRoutes());
    renderWithProviders(<LivePage />);
    await screen.findByText('Channel 3');

    // Nothing playing: "previous" wraps from before the start.
    fireEvent.click(screen.getByLabelText('Previous channel'));
    await waitFor(() => expect(plays(calls)).toEqual(['101']));
    fireEvent.click(screen.getByLabelText('Next channel'));
    await waitFor(() => expect(plays(calls)).toEqual(['101', '102']));
    fireEvent.keyDown(window, { key: 'PageDown' });
    await waitFor(() => expect(plays(calls)).toEqual(['101', '102', '100']));
    fireEvent.keyDown(window, { key: '-' });
    await waitFor(() => expect(plays(calls).at(-1)).toBe('101'));
    fireEvent.keyDown(window, { key: '+' });
    await waitFor(() => expect(plays(calls).at(-1)).toBe('100'));
    fireEvent.keyDown(window, { key: 'PageUp' });
    await waitFor(() => expect(plays(calls).at(-1)).toBe('102'));
    expect(document.querySelector('.ch-row.active')!.textContent).toContain('Channel 3');

    const n = plays(calls).length;
    const input = document.createElement('input');
    document.body.appendChild(input);
    fireEvent.keyDown(input, { key: 'PageDown' });
    fireEvent.keyDown(window, { key: 'x' });
    await act(async () => {});
    expect(plays(calls).length).toBe(n);
    input.remove();
  });

  test('ignores a stale play result and shows play errors for the current request only', async () => {
    const first = deferred();
    const second = deferred();
    const queue = [first, second];
    const calls = mockApi(baseRoutes({ 'POST /api/p/1/play': () => queue.shift()!.promise }));
    renderWithProviders(<LivePage />);
    fireEvent.click((await screen.findByText('Channel 1')).closest('.ch-row')!);
    fireEvent.click(screen.getByText('Channel 2').closest('.ch-row')!);
    await waitFor(() => expect(plays(calls)).toEqual(['100', '101']));

    // Older request finishes last-but-first: ignored, no history saved for it.
    await act(async () => first.resolve(source));
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    expect(document.querySelector('video')!.getAttribute('src')).toBeNull();

    await act(async () => second.resolve(reply(500, { error: 'Portal said no' })));
    expect(await screen.findByText('Portal said no')).toBeInTheDocument();

    // A stale failure is swallowed.
    const third = deferred();
    const fourth = deferred();
    queue.push(third, fourth);
    fireEvent.click(screen.getByText('Channel 3').closest('.ch-row')!);
    expect(screen.queryByText('Portal said no')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Channel 1').closest('.ch-row')!);
    await act(async () => third.resolve(reply(500, { error: 'stale failure' })));
    expect(screen.queryByText('stale failure')).not.toBeInTheDocument();
    await act(async () => fourth.resolve(source));
    await waitFor(() => expect(document.querySelector('video')!.getAttribute('src')).toBe('/stream/1.mp4'));
  });

  test('history failures are ignored and play() rejections inside the tap are swallowed', async () => {
    vi.mocked(HTMLMediaElement.prototype.play).mockImplementationOnce(() => Promise.reject(new Error('NotAllowed')));
    const calls = mockApi(baseRoutes({ 'PUT /api/p/1/history': reply(500, { error: 'db down' }) }));
    renderWithProviders(<LivePage />);
    fireEvent.click((await screen.findByText('Channel 2')).closest('.ch-row')!);
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT' && c.path === '/api/p/1/history')).toBe(true));
    await act(async () => {});
    expect(screen.queryByText('db down')).not.toBeInTheDocument();
  });

  test('refreshes the Recent group after saving history', async () => {
    localStorage.setItem('lumen.live.cat.1', '"recent"');
    localStorage.setItem('lumen.live.last.1', JSON.stringify(channels[1]));
    const calls = mockApi(baseRoutes());
    renderWithProviders(<LivePage />);
    await screen.findByText('Channels you watch show up here.');
    const recentFetches = () =>
      calls.filter((c) => c.path === '/api/p/1/live/channels' && c.url.searchParams.get('category') === 'recent').length;
    expect(recentFetches()).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'Resume Channel 2' }));
    await waitFor(() => expect(recentFetches()).toBe(2));
    expect(plays(calls)).toEqual(['101']);
  });

  test('toggles a channel favorite', async () => {
    const calls = mockApi(baseRoutes());
    renderWithProviders(<LivePage />);
    await screen.findByText('Channel 1');
    fireEvent.click(screen.getAllByLabelText('Add to favorites')[0]);
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PUT' && c.path === '/api/p/1/favorites')?.body).toEqual({
        kind: 'live',
        itemId: '100',
        title: 'Channel 1',
        poster: null,
        data: null,
      }),
    );
    expect(plays(calls)).toEqual([]);
  });

  test('"Try again" after a playback error replays the current channel', async () => {
    const calls = mockApi(baseRoutes());
    renderWithProviders(<LivePage />);
    fireEvent.click((await screen.findByText('Channel 2')).closest('.ch-row')!);
    await waitFor(() => expect(plays(calls)).toEqual(['101']));
    const v = document.querySelector('video')!;
    await waitFor(() => expect(v.getAttribute('src')).toBeTruthy());
    Object.defineProperty(v, 'error', { configurable: true, value: { code: 4 } });
    fireEvent.error(v);
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(plays(calls)).toEqual(['101', '101']));
  });

  describe('fullscreen', () => {
    const docProps = ['fullscreenElement', 'fullscreenEnabled', 'exitFullscreen'] as const;
    afterEach(() => {
      for (const p of docProps) delete (document as any)[p];
      delete (HTMLElement.prototype as any).requestFullscreen;
    });

    async function setup() {
      const calls = mockApi(baseRoutes());
      renderWithProviders(<LivePage />);
      await screen.findByText('Channel 1');
      return calls;
    }
    const preview = () => document.querySelector('.live-preview')!;

    test('app-level fullscreen works without the Fullscreen API (iPhone): channel title, zap keys, exit', async () => {
      const calls = await setup();
      // Nothing shown yet: no title overlay.
      fireEvent.click(screen.getByLabelText('Fullscreen'));
      expect(preview()).toHaveClass('is-full');
      expect(document.querySelector('.full-info')).toBeNull();
      fireEvent.click(screen.getByLabelText('Exit fullscreen'));
      expect(preview()).not.toHaveClass('is-full');

      // Arrow keys only zap while fullscreen.
      fireEvent.keyDown(window, { key: 'ArrowDown' });
      await act(async () => {});
      expect(plays(calls)).toEqual([]);
      fireEvent.keyDown(window, { key: 'f' });
      expect(preview()).toHaveClass('is-full');
      fireEvent.keyDown(window, { key: 'ArrowDown' });
      await waitFor(() => expect(plays(calls)).toEqual(['100']));
      expect(document.querySelector('.full-info')!.textContent).toBe('1 · Channel 1');
      fireEvent.keyDown(window, { key: 'ArrowUp' });
      await waitFor(() => expect(plays(calls)).toEqual(['100', '102']));
      expect(document.querySelector('.full-info')!.textContent).toBe('3 · Channel 3');

      fireEvent.keyDown(window, { key: 'Escape' });
      expect(preview()).not.toHaveClass('is-full');
      // Escape outside fullscreen is ignored.
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(preview()).not.toHaveClass('is-full');
    });

    test('also requests real fullscreen on the player box where allowed, and exits it', async () => {
      const req = vi.fn(() => Promise.reject(new Error('denied')));
      const exit = vi.fn(() => Promise.reject(new Error('nope')));
      (HTMLElement.prototype as any).requestFullscreen = req;
      Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: true });
      Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: exit });
      await setup();
      fireEvent.click(screen.getByLabelText('Fullscreen'));
      expect(req).toHaveBeenCalledTimes(1);
      expect(req.mock.contexts[0]).toBe(document.querySelector('.player-box'));
      expect(preview()).toHaveClass('is-full');

      // Exiting without real fullscreen active doesn't call exitFullscreen...
      fireEvent.click(screen.getByLabelText('Exit fullscreen'));
      expect(exit).not.toHaveBeenCalled();
      // ...with it active, it does (and a rejection is harmless).
      fireEvent.click(screen.getByLabelText('Fullscreen'));
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: document.querySelector('.player-box') });
      fireEvent.click(screen.getByLabelText('Exit fullscreen'));
      expect(exit).toHaveBeenCalledTimes(1);
      await act(async () => {});
    });

    test('the API present but disabled: app-level fullscreen only; titles the last channel (no number)', async () => {
      const req = vi.fn();
      (HTMLElement.prototype as any).requestFullscreen = req;
      Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: false });
      localStorage.setItem('lumen.live.last.1', JSON.stringify(makeChannel(5, { id: 'x/1', number: null, name: 'Saved' })));
      await setup();
      fireEvent.click(screen.getByLabelText('Fullscreen'));
      expect(req).not.toHaveBeenCalled();
      expect(preview()).toHaveClass('is-full');
      expect(document.querySelector('.full-info')!.textContent).toBe('Saved');
    });

    test('leaving real fullscreen (Esc / system gesture) leaves fullscreen mode', async () => {
      await setup();
      fireEvent.click(screen.getByLabelText('Fullscreen'));
      // Entering real fullscreen fires the event too: still fullscreen.
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: document.body });
      fireEvent(document, new Event('fullscreenchange'));
      expect(preview()).toHaveClass('is-full');
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null });
      fireEvent(document, new Event('fullscreenchange'));
      expect(preview()).not.toHaveClass('is-full');
    });
  });
});
