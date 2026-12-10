import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { dayLabel, episodeLabel, HistoryPage } from '../../src/pages/HistoryPage';
import type { HistoryEntry } from '../../src/types';
import { makePortal, mockApi, newQueryClient, renderWithProviders, reply, type ApiCall } from '../utils';

// Local noon on a fixed day, so "Today"/"Yesterday" never depends on when the tests run.
const NOW = new Date(2026, 5, 15, 12, 0, 0);
const at = (daysAgo: number, hour = 10) => Math.floor(new Date(2026, 5, 15 - daysAgo, hour, 0, 0).getTime() / 1000);

const hist = (over: Partial<HistoryEntry>): HistoryEntry => ({
  kind: 'vod',
  id: 'x',
  name: null,
  poster: null,
  data: null,
  position: 0,
  duration: 0,
  watched_at: at(0),
  ...over,
});
const ep = (id: string, name: string | null, data: Record<string, unknown> | null, over: Partial<HistoryEntry> = {}) =>
  hist({ kind: 'episode', id, name, data: data && JSON.stringify(data), ...over });

const movies = [
  hist({ id: 'm1', name: 'Arrival', poster: 'a.jpg', position: 1800, duration: 7200, watched_at: at(0, 11) }),
  hist({ id: 'm2', name: 'Heat', position: 7000, duration: 7200, watched_at: at(0, 9) }),
  hist({ id: 'm3', name: null, position: 120, duration: 0, watched_at: at(1) }),
  hist({ id: 'm4', name: 'Up', position: 10, duration: 5400, watched_at: at(400) }),
];

const full = { seriesId: 's1', seriesKind: 'series', seriesName: 'Dark', seasonName: 'Season 1', episode: 2, episodeName: 'Lies', cmd: 'c12' };
const shows = [
  ep('s1:1:2', 'Dark', full, { position: 600, duration: 3000 }),
  ep('s2:1:1', 'Fallback name', { ...full, seriesId: 's2', seriesName: undefined, cmd: 'c2' }),
  ep('s3:1:1', null, { ...full, seriesId: 's3', seriesName: undefined, cmd: 'c3' }),
  ep('s4:2:3', 'Old entry', null),
  ep('s5:1:1', 'No id', { cmd: 'c5' }),
  ep('v1:1:1', 'Vod show', { cmd: 'c6', seriesId: 'v1', seriesName: 'Vod show', seriesKind: 'vod' }),
  ep('s7:1:1', 'No episode', { cmd: 'c7', seriesId: 's7', seriesKind: 'series' }),
  ep('s8:1:1', null, null),
  ep('s9:3:4', 'By id', { seriesId: 's9', seriesKind: 'vod', seriesName: 'By id', episode: 4, seasonId: '3', episodeId: 'e94' }),
];

const source = { sessionId: 's', url: '/stream/1.mp4', type: 'file', offset: 0, seek: 0 };
const plays = (calls: ApiCall[]) => calls.filter((c) => c.path === '/api/p/1/play').map((c) => c.body);
const row = (title: string) => screen.getByText(title, { selector: '.history-title' }).closest('li')!;

function setup(over: Record<string, unknown> = {}, data = { vod: movies, episode: shows }) {
  const calls = mockApi({
    'GET /api/portals': [makePortal()],
    'GET /api/p/1/history': (c: ApiCall) => (c.url.searchParams.get('kind') === 'episode' ? data.episode : data.vod),
    'GET /api/p/1/favorites': [],
    'POST /api/p/1/play': source,
    'PUT /api/p/1/history': { ok: true },
    'DELETE /api/p/1/history': { ok: true, removed: 4 },
    ...over,
  });
  const client = newQueryClient();
  client.setQueryData(['portals'], [makePortal()]);
  renderWithProviders(<HistoryPage />, { client });
  return calls;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('dayLabel / episodeLabel', () => {
  test('today, yesterday, this year and other years', () => {
    const now = NOW.getTime();
    expect(dayLabel(at(0, 0), now)).toBe('Today');
    expect(dayLabel(at(1, 23), now)).toBe('Yesterday');
    expect(dayLabel(at(3), now)).toBe(new Date(2026, 5, 12).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' }));
    expect(dayLabel(at(400), now)).toMatch(/2025/);
    expect(dayLabel(at(0))).toBe('Today'); // defaults to the current time
  });

  test('uses stored season/episode names, else the id', () => {
    expect(episodeLabel('s1:1:2', { seasonName: 'Season One', episodeName: 'Lies' })).toBe('Season One · Lies');
    expect(episodeLabel('s4:2:3', {})).toBe('Season 2 · Episode 3');
  });
});

describe('HistoryPage — movies', () => {
  test('lists movies by day with status, progress and the right action', async () => {
    setup();
    expect(screen.getByRole('heading', { name: 'History' })).toBeInTheDocument();
    expect(await screen.findByText('Arrival')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Movies' })).toHaveAttribute('aria-selected', 'true');
    expect([...document.querySelectorAll('.history-day h2')].map((h) => h.textContent)).toEqual([
      'Today',
      'Yesterday',
      dayLabel(at(400), NOW.getTime()),
    ]);
    expect(within(row('Arrival')).getByText(/^1:30:00 left · /)).toBeInTheDocument();
    expect(within(row('Arrival')).getByText('Resume')).toBeInTheDocument();
    expect(within(row('Heat')).getByText(/^Watched · /)).toBeInTheDocument();
    expect(within(row('Heat')).getByText('Play again')).toBeInTheDocument();
    expect(within(row('Untitled')).getByText(/^Stopped at 2:00 · /)).toBeInTheDocument();
    expect(within(row('Up')).getByText('Play')).toBeInTheDocument();
    // progress bars only for entries with a known duration
    expect(document.querySelectorAll('.history-row .progress')).toHaveLength(3);
    expect(document.querySelector('.history-sub')).toBeNull();
  });

  test('resumes, replays from the start, and plays untitled movies', async () => {
    const calls = setup();
    await screen.findByText('Arrival');
    fireEvent.click(within(row('Arrival')).getByText('Resume').closest('button')!);
    await waitFor(() => expect(plays(calls)).toEqual([{ kind: 'vod', id: 'm1', start: 1800 }]));
    expect(document.querySelector('.player-title')!.textContent).toBe('Arrival');
    fireEvent.click(within(row('Heat')).getByText('Play again').closest('button')!);
    await waitFor(() => expect(plays(calls).at(-1)).toEqual({ kind: 'vod', id: 'm2', start: 0 }));
    // Unknown duration: still resumes where it stopped.
    fireEvent.click(within(row('Untitled')).getByText('Resume').closest('button')!);
    await waitFor(() => expect(plays(calls).at(-1)).toEqual({ kind: 'vod', id: 'm3', start: 120 }));
    expect(document.querySelector('.player-title')!.textContent).toBe('');
  });

  test('opens movie details', async () => {
    setup({
      'GET /api/p/1/vod/items/m1': { id: 'm1', name: 'Arrival', poster: null, description: 'Aliens arrive.' },
      'GET /api/p/1/vod/items/m3': { id: 'm3', name: '', poster: null },
    });
    await screen.findByText('Arrival');
    fireEvent.click(screen.getByRole('button', { name: 'Details for Arrival' }));
    expect(await screen.findByText('Aliens arrive.')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(document.querySelector('.sheet-backdrop') ?? document.body);
    fireEvent.click(screen.getByRole('button', { name: 'Details for Untitled' }));
    await waitFor(() => expect(document.querySelector('.vod-detail h2')!.textContent).toBe(''));
  });

  test('removes one entry and clears the list after confirming', async () => {
    const calls = setup({ 'DELETE /api/p/1/history/vod/m1': { ok: true } });
    await screen.findByText('Arrival');
    fireEvent.click(screen.getByRole('button', { name: 'Remove Arrival from history' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE' && c.path === '/api/p/1/history/vod/m1')).toBe(true));
    await waitFor(() => expect(calls.filter((c) => c.method === 'GET' && c.path === '/api/p/1/history')).toHaveLength(2));

    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(confirm).toHaveBeenCalledWith('Clear all movies history? Resume points will be lost.');
    expect(calls.some((c) => c.method === 'DELETE' && c.path === '/api/p/1/history')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => {
      const del = calls.find((c) => c.method === 'DELETE' && c.path === '/api/p/1/history')!;
      expect(del.url.searchParams.get('kind')).toBe('vod');
    });
  });

  test('empty, loading and error states', async () => {
    let resolve!: (v: unknown) => void;
    setup({ 'GET /api/p/1/history': () => new Promise((r) => (resolve = r)) });
    expect(document.querySelector('.spinner')).not.toBeNull();
    await act(async () => resolve([]));
    expect(await screen.findByText('Movies you watch will show up here.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull();
  });

  test('shows load errors', async () => {
    setup({ 'GET /api/p/1/history': reply(500, { error: 'Database is locked' }) });
    expect(await screen.findByText('Database is locked')).toBeInTheDocument();
  });
});

describe('HistoryPage — shows', () => {
  test('switches tab (remembered), lists episodes with show and episode names', async () => {
    setup();
    await screen.findByText('Arrival');
    fireEvent.click(screen.getByRole('tab', { name: 'Shows' }));
    expect(await screen.findByText('Dark')).toBeInTheDocument();
    expect(localStorage.getItem('lumen.history.tab')).toBe('"episode"');
    expect(within(row('Dark')).getByText('Season 1 · Lies')).toBeInTheDocument();
    expect(within(row('Fallback name')).getByText('Season 1 · Lies')).toBeInTheDocument();
    expect(within(row('Old entry')).getByText('Season 2 · Episode 3')).toBeInTheDocument();
    expect(screen.getAllByText('Untitled', { selector: '.history-title' })).toHaveLength(2);
  });

  test('plays episodes that know how, resuming where you stopped', async () => {
    localStorage.setItem('lumen.history.tab', '"episode"');
    const calls = setup();
    await screen.findByText('Dark');
    fireEvent.click(within(row('Dark')).getByText('Resume').closest('button')!);
    await waitFor(() =>
      expect(plays(calls)).toEqual([{ kind: 'episode', seriesKind: 'series', seriesId: 's1', cmd: 'c12', episode: 2, start: 600 }]),
    );
    expect(document.querySelector('.player-title')!.textContent).toBe('Dark');
    expect(document.querySelector('.player-subtitle')!.textContent).toBe('Season 1 · Lies');

    // No series name stored: falls back to the entry's title, then to nothing.
    fireEvent.click(within(row('Fallback name')).getByText('Play').closest('button')!);
    await waitFor(() => expect(plays(calls).at(-1)).toMatchObject({ seriesId: 's2', cmd: 'c2' }));
    expect(document.querySelector('.player-title')!.textContent).toBe('Fallback name');
    const untitled = screen.getAllByText('Untitled', { selector: '.history-title' })[0].closest('li')!;
    fireEvent.click(within(untitled).getByText('Play').closest('button')!);
    await waitFor(() => expect(plays(calls).at(-1)).toMatchObject({ seriesId: 's3', cmd: 'c3' }));
    expect(document.querySelector('.player-title')!.textContent).toBe('');
  });

  test('episodes from has_files portals replay by season and episode id', async () => {
    localStorage.setItem('lumen.history.tab', '"episode"');
    const calls = setup();
    await screen.findByText('By id');
    fireEvent.click(within(row('By id')).getByText('Play').closest('button')!);
    await waitFor(() =>
      expect(plays(calls)).toEqual([{ kind: 'episode', seriesKind: 'vod', seriesId: 's9', episode: 4, seasonId: '3', episodeId: 'e94', start: 0 }]),
    );
  });

  test.each([
    ['Old entry', 'series', 's4'],
    ['No id', 'series', 's5'],
    ['Vod show', 'vod', 'v1'],
    ['No episode', 'series', 's7'],
  ])('"%s" cannot be replayed directly, so tapping it opens the show', async (title, kind, id) => {
    localStorage.setItem('lumen.history.tab', '"episode"');
    const calls = setup({
      [`GET /api/p/1/${kind}/items/${id}`]: { id, name: `Show ${id}`, poster: null },
      [`GET /api/p/1/${kind}/items/${id}/seasons`]: [],
    });
    await screen.findByText(title);
    // "Vod show" has everything but an episode number; the others miss cmd / ids.
    fireEvent.click(within(row(title)).getByText('Play').closest('button')!);
    expect(await screen.findByText(`Show ${id}`, { selector: 'h2' })).toBeInTheDocument();
    expect(calls.some((c) => c.path === `/api/p/1/${kind}/items/${id}`)).toBe(true);
    expect(plays(calls)).toEqual([]);
  });

  test('details for entries with and without stored show info', async () => {
    localStorage.setItem('lumen.history.tab', '"episode"');
    const calls = setup({
      'GET /api/p/1/series/items/s1': { id: 's1', name: 'Dark', poster: null },
      'GET /api/p/1/series/items/s1/seasons': [],
      'GET /api/p/1/series/items/s8': { id: 's8', name: '', poster: null },
      'GET /api/p/1/series/items/s8/seasons': [],
    });
    await screen.findByText('Dark');
    fireEvent.click(screen.getByRole('button', { name: 'Details for Dark' }));
    await waitFor(() => expect(calls.some((c) => c.path === '/api/p/1/series/items/s1')).toBe(true));
    fireEvent.click(screen.getAllByRole('button', { name: 'Details for Untitled' })[1]);
    await waitFor(() => expect(calls.some((c) => c.path === '/api/p/1/series/items/s8')).toBe(true));
  });

  test('removes an episode (id is URL-encoded) and clears shows', async () => {
    localStorage.setItem('lumen.history.tab', '"episode"');
    const calls = setup({ 'DELETE /api/p/1/history/episode/s1%3A1%3A2': { ok: true } });
    await screen.findByText('Dark');
    fireEvent.click(screen.getByRole('button', { name: 'Remove Dark from history' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE' && c.path === '/api/p/1/history/episode/s1%3A1%3A2')).toBe(true));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'DELETE' && c.path === '/api/p/1/history')!.url.searchParams.get('kind')).toBe('episode'),
    );
  });

  test('empty shows tab', async () => {
    localStorage.setItem('lumen.history.tab', '"episode"');
    setup({}, { vod: movies, episode: [] });
    expect(await screen.findByText('Episodes you watch will show up here.')).toBeInTheDocument();
  });
});
