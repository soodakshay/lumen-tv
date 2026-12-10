import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { VodDetail, VodPage } from '../../src/pages/VodPage';
import type { HistoryEntry, Season, VodItem } from '../../src/types';
import { makePortal, mockApi, newQueryClient, renderWithProviders, reply, type ApiCall } from '../utils';

const source = { sessionId: 's1', url: '/stream/m.mp4', type: 'file', offset: 0, seek: 0 };

function deferred<T = unknown>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

let width = 390;
const observers: { cb: ResizeObserverCallback; disconnected: boolean }[] = [];
beforeEach(() => {
  width = 390;
  observers.length = 0;
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => width });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      entry: { cb: ResizeObserverCallback; disconnected: boolean };
      constructor(cb: ResizeObserverCallback) {
        this.entry = { cb, disconnected: false };
        observers.push(this.entry);
      }
      observe() {}
      disconnect() {
        this.entry.disconnected = true;
      }
    },
  );
});
afterEach(() => {
  delete (HTMLElement.prototype as any).clientWidth;
});

const resize = (w: number) =>
  act(() => {
    width = w;
    observers.filter((o) => !o.disconnected).forEach((o) => o.cb([], {} as ResizeObserver));
  });

const movie = (i: number, over: Partial<VodItem> = {}): VodItem => ({ id: `m${i}`, name: `Movie ${i}`, poster: null, ...over });
const hist = (over: Partial<HistoryEntry>): HistoryEntry => ({
  kind: 'vod',
  id: 'x',
  name: null,
  poster: null,
  data: null,
  position: 0,
  duration: 0,
  watched_at: 0,
  ...over,
});

function routes(over: Record<string, unknown> = {}) {
  return {
    'GET /api/portals': [makePortal()],
    'GET /api/p/1/vod/categories': [
      { id: 'c1', title: 'Action', hidden: 0, censored: 0, count: 120 },
      { id: 'c2', title: 'Hidden', hidden: 1, censored: 0, count: 1 },
      { id: 'c3', title: 'Drama', hidden: 0, censored: 0, count: null },
    ],
    'GET /api/p/1/series/categories': [],
    'GET /api/p/1/favorites': [],
    'PUT /api/p/1/favorites': { ok: true },
    'GET /api/p/1/history': [],
    'PUT /api/p/1/history': { ok: true },
    'POST /api/p/1/play': source,
    ...over,
  };
}

const itemCalls = (calls: ApiCall[], kind = 'vod') =>
  calls.filter((c) => c.path === `/api/p/1/${kind}/items`).map((c) => Object.fromEntries(c.url.searchParams));
const plays = (calls: ApiCall[]) => calls.filter((c) => c.path === '/api/p/1/play').map((c) => c.body);
const posters = () => [...document.querySelectorAll('.poster-name')].map((e) => e.textContent);

describe('VodPage', () => {
  test('opens the first visible category and pages through it as the grid scrolls', async () => {
    const all = Array.from({ length: 120 }, (_, i) => movie(i));
    all[0] = movie(0, { rating: '7.5', year: '1999' });
    const calls = mockApi(
      routes({
        'GET /api/p/1/vod/items': (c: ApiCall) => {
          const off = Number(c.url.searchParams.get('offset'));
          return { items: all.slice(off, off + 90), total: 120, complete: true };
        },
      }),
    );
    renderWithProviders(<VodPage kind="vod" />);
    expect(await screen.findByText('Loading from portal…')).toBeInTheDocument();
    expect(await screen.findByText('Movie 119')).toBeInTheDocument();
    expect(itemCalls(calls)).toEqual([
      { category: 'c1', offset: '0', limit: '90' },
      { category: 'c1', offset: '90', limit: '90' },
    ]);
    expect(posters()).toHaveLength(120);
    expect(screen.getByText('★ 7.5')).toBeInTheDocument();
    expect(screen.getByText('1999')).toHaveClass('poster-year');
    expect(screen.queryByText('Hidden')).not.toBeInTheDocument();
    expect(document.querySelector('.group.active')!.textContent).toContain('Action');
    // Phone width: 2 big columns; tablets and desktops get more columns on resize.
    const cols = () => (document.querySelector('.poster-row') as HTMLElement).style.gridTemplateColumns;
    expect(cols()).toBe('repeat(2, 1fr)');
    resize(700);
    expect(cols()).toBe('repeat(4, 1fr)');
    resize(1000);
    expect(cols()).toBe('repeat(5, 1fr)');
    expect((globalThis as any).__virtualizer.measure).toHaveBeenCalled();
  });

  test('filters a category by text, and shows empty and error states', async () => {
    const calls = mockApi(
      routes({
        'GET /api/p/1/vod/items': (c: ApiCall) => {
          if (c.url.searchParams.get('category') === 'c3') return reply(502, { error: 'Portal timeout' });
          return c.url.searchParams.get('q') ? { items: [], total: 0, complete: true } : { items: [movie(1)] };
        },
      }),
    );
    renderWithProviders(<VodPage kind="vod" />);
    expect(await screen.findByText('Movie 1')).toBeInTheDocument();
    // No total reported: nothing more to load.
    expect(itemCalls(calls)).toHaveLength(1);

    fireEvent.change(screen.getByPlaceholderText('Filter this category'), { target: { value: '  zz top ' } });
    expect(await screen.findByText('No matches.')).toBeInTheDocument();
    expect(itemCalls(calls).at(-1)).toEqual({ category: 'c1', offset: '0', limit: '90', q: 'zz top' });
    expect(calls.at(-1)!.url.search).toContain('q=zz%20top');

    fireEvent.click(screen.getByText('Drama'));
    expect(await screen.findByText('Portal timeout')).toBeInTheDocument();
    expect(localStorage.getItem('lumen.vod.cat.1')).toBe('"c3"');
  });

  test('an empty category without a filter says so', async () => {
    localStorage.setItem('lumen.vod.cat.1', '"c3"');
    mockApi(routes({ 'GET /api/p/1/vod/items': { items: [], total: 0, complete: true } }));
    renderWithProviders(<VodPage kind="vod" />);
    expect(await screen.findByText('This category is empty.')).toBeInTheDocument();
  });

  test('defaults to favorites when there are no categories, and lists saved favorites', async () => {
    const favs = deferred();
    mockApi(routes({ 'GET /api/p/1/series/categories': [], 'GET /api/p/1/favorites': () => favs.promise }));
    renderWithProviders(<VodPage kind="series" />);
    expect(await screen.findByText('Tap ☆ on a title to add it here.')).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('Filter this category')).not.toBeInTheDocument();
    expect(document.querySelector('.group.active')!.textContent).toContain('Favorites');
    await act(async () =>
      favs.resolve([
        { kind: 'series', id: 's1', name: 'Saved show', poster: 'http://img/s1.jpg', data: null },
        { kind: 'series', id: 's2', name: null, poster: null, data: null },
      ]),
    );
    expect(await screen.findByText('Saved show')).toBeInTheDocument();
    expect(posters()).toEqual(['Saved show', '']);
  });

  test('continue watching (movies) skips finished titles and shows progress', async () => {
    localStorage.setItem('lumen.vod.cat.1', '"__continue"');
    const h = deferred();
    const calls = mockApi(routes({ 'GET /api/p/1/history': () => h.promise }));
    renderWithProviders(<VodPage kind="vod" />);
    expect(await screen.findByLabelText('Loading')).toBeInTheDocument();
    await act(async () =>
      h.resolve([
        hist({ id: 'done', name: 'Finished', position: 980, duration: 1000 }),
        hist({ id: 'half', name: 'Halfway', position: 500, duration: 1000 }),
        hist({ id: 'nodur', name: null, position: 50, duration: 0 }),
      ]),
    );
    await waitFor(() => expect(posters()).toEqual(['Halfway', '']));
    expect(calls.find((c) => c.path === '/api/p/1/history')!.url.searchParams.get('kind')).toBe('vod');
    const bars = document.querySelectorAll('.poster-progress > div');
    expect(bars).toHaveLength(1);
    expect((bars[0] as HTMLElement).style.width).toBe('50%');
  });

  test('continue watching (movies) with nothing in progress', async () => {
    localStorage.setItem('lumen.vod.cat.1', '"__continue"');
    mockApi(routes());
    renderWithProviders(<VodPage kind="vod" />);
    expect(await screen.findByText('Nothing in progress yet.')).toBeInTheDocument();
  });

  test('continue watching (series) groups episodes by show', async () => {
    localStorage.setItem('lumen.series.cat.1', '"__continue"');
    const ep = (id: string, data: unknown, name: string | null = null) =>
      hist({ kind: 'episode', id, name, data: data == null ? null : JSON.stringify(data) });
    const calls = mockApi(
      routes({
        'GET /api/p/1/history': [
          ep('s1:1:2', { seriesId: 's1', seriesKind: 'series', seriesName: 'Show One' }),
          ep('s1:1:1', { seriesId: 's1', seriesKind: 'series', seriesName: 'Show One' }),
          ep('v1:1:1', { seriesId: 'v1', seriesKind: 'vod', seriesName: 'Movie-series' }),
          ep('orphan', null, 'Orphan'),
          ep('s2:1:1', { seriesId: 's2', seriesKind: 'series' }, 'Entry name'),
          ep('s3:1:1', { seriesId: 's3', seriesKind: 'series' }),
        ],
      }),
    );
    renderWithProviders(<VodPage kind="series" />);
    await waitFor(() => expect(posters()).toEqual(['Show One', 'Entry name', '']));
    expect(calls.find((c) => c.path === '/api/p/1/history')!.url.searchParams.get('kind')).toBe('episode');
  });

  test('selecting a poster opens its details', async () => {
    mockApi(
      routes({
        'GET /api/p/1/vod/items': { items: [movie(1)], total: 1, complete: true },
        'GET /api/p/1/vod/items/m1': movie(1, { description: 'A plot' }),
      }),
    );
    renderWithProviders(<VodPage kind="vod" />);
    fireEvent.click((await screen.findByText('Movie 1')).closest('button')!);
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('A plot')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByLabelText('Close'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('VodDetail', () => {
  function renderDetail(kind: 'vod' | 'series', item: VodItem, over: Record<string, unknown> = {}) {
    const onClose = vi.fn();
    const calls = mockApi(routes(over));
    // VodDetail is only opened once a portal is active; seed it so queries start with the real pid.
    const client = newQueryClient();
    client.setQueryData(['portals'], [makePortal()]);
    renderWithProviders(<VodDetail kind={kind} item={item} onClose={onClose} />, { client });
    return { calls, onClose, client };
  }

  test('shows full movie details and plays from the start', async () => {
    const { calls, onClose } = renderDetail('vod', movie(1), {
      'GET /api/p/1/vod/items/m1': movie(1, {
        o_name: 'Le Film',
        year: '2001',
        duration: '95',
        genres: 'Drama',
        rating: '8.1',
        description: 'Plot text',
        director: 'Someone',
        actors: 'A, B',
        poster: 'http://img/m1.jpg',
      }),
    });
    expect(await screen.findByText('Le Film')).toBeInTheDocument();
    expect(screen.getByText('2001 · 95 min · Drama · ★ 8.1')).toBeInTheDocument();
    expect(screen.getByText('Plot text')).toBeInTheDocument();
    expect(screen.getByText('Someone')).toBeInTheDocument();
    expect(screen.getByText('A, B')).toBeInTheDocument();
    expect(screen.queryByText('Start over')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Play/ }));
    expect(onClose).toHaveBeenCalled();
    await waitFor(() => expect(plays(calls)).toEqual([{ kind: 'vod', id: 'm1', start: 0 }]));
    expect(document.querySelector('.player-subtitle')!.textContent).toBe('2001 · Drama');
  });

  test('a minimal movie has no subtitle, original name or credits', async () => {
    const detail = deferred();
    const { calls } = renderDetail('vod', movie(2, { o_name: 'Movie 2' }), { 'GET /api/p/1/vod/items/m2': () => detail.promise });
    expect(screen.getByRole('heading', { name: 'Movie 2' })).toBeInTheDocument();
    expect(document.querySelector('.vd-oname')).toBeNull();
    expect(document.querySelector('.vd-credit')).toBeNull();
    expect(document.querySelector('.vd-meta')!.textContent).toBe('');
    await act(async () => detail.resolve(movie(2, { name: 'Movie 2 (full)' })));
    expect(await screen.findByRole('heading', { name: 'Movie 2 (full)' })).toBeInTheDocument();
    expect(screen.getByText('Movie 2')).toHaveClass('vd-oname');
    fireEvent.click(screen.getByRole('button', { name: /Play/ }));
    await waitFor(() => expect(plays(calls)).toHaveLength(1));
    expect(document.querySelector('.player-subtitle')).toBeNull();
  });

  test('offers resume and start over for a partly watched movie', async () => {
    const { calls } = renderDetail('vod', movie(3), {
      'GET /api/p/1/vod/items/m3': movie(3),
      'GET /api/p/1/history': [hist({ id: 'other', position: 100 }), hist({ id: 'm3', position: 600, duration: 6000 })],
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Resume 10:00' }));
    await waitFor(() => expect(plays(calls)).toEqual([{ kind: 'vod', id: 'm3', start: 600 }]));
    fireEvent.click(screen.getByRole('button', { name: 'Start over' }));
    await waitFor(() => expect(plays(calls).at(-1)).toEqual({ kind: 'vod', id: 'm3', start: 0 }));
  });

  test.each([
    ['barely started', { position: 20, duration: 6000 }, false],
    ['nearly finished', { position: 5900, duration: 6000 }, false],
    ['unknown duration', { position: 90, duration: 0 }, true],
  ])('resume rules: %s', async (_, h, expected) => {
    const { client } = renderDetail('vod', movie(4), { 'GET /api/p/1/vod/items/m4': movie(4), 'GET /api/p/1/history': [hist({ id: 'm4', ...h })] });
    await waitFor(() => expect(client.getQueryState(['history', 1, 'vod', ''])?.status).toBe('success'));
    expect(screen.queryByRole('button', { name: 'Start over' }) !== null).toBe(expected);
    expect(screen.getByRole('button', { name: expected ? /^Resume/ : 'Play' })).toBeInTheDocument();
  });

  test('adds and removes a favorite', async () => {
    let favs: unknown[] = [];
    const { calls } = renderDetail('vod', movie(5, { poster: 'p.jpg' }), {
      'GET /api/p/1/vod/items/m5': movie(5, { poster: 'p.jpg' }),
      'GET /api/p/1/favorites': () => favs,
      'PUT /api/p/1/favorites': () => {
        favs = [{ kind: 'vod', id: 'm5', name: 'Movie 5', poster: 'p.jpg', data: null }];
        return { ok: true };
      },
      'DELETE /api/p/1/favorites/vod/m5': () => {
        favs = [];
        return { ok: true };
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Favorite' }));
    expect(await screen.findByRole('button', { name: 'Favorited' })).toHaveClass('on');
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({ kind: 'vod', itemId: 'm5', title: 'Movie 5', poster: 'p.jpg', data: null });
    fireEvent.click(screen.getByRole('button', { name: 'Favorited' }));
    expect(await screen.findByRole('button', { name: 'Favorite' })).not.toHaveClass('on');
    expect(calls.some((c) => c.method === 'DELETE' && c.path === '/api/p/1/favorites/vod/m5')).toBe(true);
  });

  describe('episodes', () => {
    const seasons: Season[] = [
      {
        id: '1',
        name: 'Season 1',
        episodes: [
          { num: 1, name: 'Pilot', cmd: 'c11' },
          { num: 2, name: 'Second', cmd: 'c12' },
        ],
      },
      {
        id: '2',
        name: 'Season 2',
        episodes: [
          { num: 1, name: 'Return', cmd: '', id: 'e21' },
          { num: 2, name: 'Finale', cmd: 'c22' },
          { num: 3, name: 'Bonus', cmd: 'c23' },
        ],
      },
    ];

    function episodeRoutes(history: HistoryEntry[], over: Record<string, unknown> = {}) {
      return {
        'GET /api/p/1/series/items/s1': { id: 's1', name: 'Show', poster: 'show.jpg', year: '2020', duration: '45' },
        'GET /api/p/1/series/items/s1/seasons': seasons,
        'GET /api/p/1/history': (c: ApiCall) => (c.url.searchParams.get('prefix') === 's1:' ? history : []),
        ...over,
      };
    }

    test('opens on the last watched season, shows progress, switches seasons and plays an episode', async () => {
      const ep = (id: string, position: number, duration: number) => hist({ kind: 'episode', id, position, duration });
      const { calls, onClose } = renderDetail(
        'series',
        { id: 's1', name: 'Show', poster: null },
        episodeRoutes([ep('s1:2:1', 300, 3000), ep('s1:2:2', 2900, 3000), ep('s1:2:3', 40, 0), ep('s1:1:2', 10, 3000)]),
      );
      expect(screen.getByText('Loading episodes…')).toBeInTheDocument();
      expect(await screen.findByText('Return')).toBeInTheDocument();
      // Series: no play button, no running time in the meta line.
      expect(screen.queryByRole('button', { name: /^Play/ })).not.toBeInTheDocument();
      expect(document.querySelector('.vd-meta')!.textContent).toBe('2020');
      expect(screen.getByText('Season 2')).toHaveClass('active');
      expect(screen.getByText(/resume 5:00/)).toBeInTheDocument();
      expect(screen.getByText(/watched/)).toBeInTheDocument();
      expect(document.querySelectorAll('.ep-progress')).toHaveLength(2);
      const historyCall = calls.find((c) => c.url.searchParams.get('prefix'))!;
      expect(Object.fromEntries(historyCall.url.searchParams)).toEqual({ kind: 'episode', prefix: 's1:' });

      fireEvent.click(screen.getByText('Return').closest('button')!);
      expect(onClose).toHaveBeenCalledTimes(1);
      await waitFor(() =>
        // has_files-style episode: no cmd, played by season + episode id.
        expect(plays(calls)).toEqual([
          { kind: 'episode', seriesKind: 'series', seriesId: 's1', cmd: '', episode: 1, seasonId: '2', episodeId: 'e21', start: 300 },
        ]),
      );
      expect(document.querySelector('.player-title')!.textContent).toBe('Show');
      expect(document.querySelector('.player-subtitle')!.textContent).toBe('Season 2 · Return');

      fireEvent.click(screen.getByText('Season 1'));
      expect(screen.getByText('Season 1')).toHaveClass('active');
      expect(document.querySelectorAll('.ep-progress')).toHaveLength(1);
      fireEvent.click(screen.getByText('Second').closest('button')!);
      await waitFor(() => expect(plays(calls).at(-1)).toMatchObject({ cmd: 'c12', episode: 2, start: 0 }));
    });

    test('defaults to the first season, without tabs when there is only one', async () => {
      renderDetail(
        'series',
        { id: 's1', name: 'Show', poster: null },
        episodeRoutes([], { 'GET /api/p/1/series/items/s1/seasons': [seasons[0]] }),
      );
      expect(await screen.findByText('Pilot')).toBeInTheDocument();
      expect(document.querySelector('.season-tabs')).toBeNull();
    });

    test('a movie flagged as a series shows episodes (series list or isSeries flag)', async () => {
      renderDetail('vod', movie(6), {
        'GET /api/p/1/vod/items/m6': movie(6, { extra: JSON.stringify({ series: [1, 2] }), duration: '30' }),
        'GET /api/p/1/vod/items/m6/seasons': [],
      });
      expect(await screen.findByText('No episodes found.')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Play/ })).not.toBeInTheDocument();
      expect(document.querySelector('.vd-meta')!.textContent).toBe('');
    });

    test('isSeries flag and seasons errors', async () => {
      renderDetail('vod', movie(7, { extra: JSON.stringify({ isSeries: true }) }), {
        'GET /api/p/1/vod/items/m7': {},
        'GET /api/p/1/vod/items/m7/seasons': reply(500, { error: 'No seasons today' }),
      });
      expect(await screen.findByText('No seasons today')).toBeInTheDocument();
    });
  });
});
