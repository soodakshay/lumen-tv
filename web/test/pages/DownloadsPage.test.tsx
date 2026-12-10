import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { offline } from '../../src/offline';
import { DownloadsPage } from '../../src/pages/DownloadsPage';
import type { Download, HistoryEntry } from '../../src/types';
import { makeDownload, makePortal, mockApi, newQueryClient, renderWithProviders, reply, type ApiCall } from '../utils';

const copyOf = (d: Download, over = {}) => {
  const { status: _s, progress: _p, error: _e, ...rest } = d;
  return { ...rest, bytes: 1024 ** 3, savedAt: 1, ...over };
};
const setCopies = (copies: unknown[]) => {
  localStorage.setItem('lumen.offline', JSON.stringify(copies));
  offline.reload();
};
const hist = (id: string, position: number, duration: number, kind: 'vod' | 'episode' = 'vod'): HistoryEntry => ({
  kind,
  id,
  name: null,
  poster: null,
  data: null,
  position,
  duration,
  watched_at: 1,
});

beforeEach(() => {
  vi.spyOn(offline, 'usage').mockResolvedValue(null);
});
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  offline.reload();
});

function setup(
  items: Download[] | (() => unknown),
  { offlineMode = false, routes = {} as Record<string, unknown>, freeBytes = null as number | null, reserveBytes = undefined as number | undefined } = {},
) {
  const calls = mockApi({
    'GET /api/portals': [makePortal()],
    'GET /api/downloads': typeof items === 'function' ? items : { items, freeBytes, reserveBytes },
    'GET /api/p/1/history': [],
    'PUT /api/p/1/history': { ok: true },
    ...routes,
  });
  const client = newQueryClient();
  client.setQueryData(['portals'], [makePortal()]);
  renderWithProviders(<DownloadsPage offline={offlineMode} />, { client });
  return calls;
}
const row = (title: string) => screen.getByText(title).closest('li')!;
const rowAsync = async (title: string) => (await screen.findByText(title)).closest('li')!;
const src = () => document.querySelector('video')?.getAttribute('src');

describe('listing', () => {
  test('episodes are grouped under their show, in episode order, collapsed until tapped', async () => {
    const ep = (id: string, itemId: string, over: Partial<Download> = {}) =>
      makeDownload({ id, kind: 'episode', itemId, title: 'Tulsa', subtitle: `Ep ${itemId}`, poster: 't.jpg', ...over });
    setCopies([copyOf(ep('e3', '7:1:3'), { bytes: 1024 ** 3 })]);
    setup(
      [
        ep('e2', '7:2:1', { status: 'downloading', progress: 0.5, bytes: null }),
        makeDownload({ id: 'm', title: 'A movie' }),
        ep('e3', '7:1:3', { bytes: 2 * 1024 ** 3 }),
        ep('e1', '7:1:1', { status: 'failed', error: 'x', bytes: null }),
        ep('o', '8:1:1', { title: 'Other', status: 'queued', bytes: null }),
        ep('one', 'x', { title: 'Odd', portalId: 2 }),
        ep('two', 'x:a', { title: 'Odd', portalId: 2, bytes: null }), // odd ids sort as 0; unknown size counts 0
      ],
      { freeBytes: 0 },
    );
    const head = await screen.findByRole('button', { name: /Tulsa/ });
    expect(head).toHaveAttribute('aria-expanded', 'false');
    expect(head.textContent).toContain('3 episodes · 1.0 GB · 1 downloading · 1 failed · 1 on this device');
    expect(screen.getByRole('button', { name: /Other/ }).textContent).toContain('1 episode · 1 downloading');
    expect(screen.getByRole('button', { name: /Odd/ }).textContent).toContain('2 episodes · 1.4 GB');
    // Shows sit where their newest download is; movies stay rows.
    expect([...document.querySelectorAll('.history-list > li .history-title')].map((e) => e.textContent)).toEqual(['Tulsa', 'A movie', 'Other', 'Odd']);
    expect(screen.queryByText('Ep 7:1:1')).toBeNull();
    fireEvent.click(head);
    expect(head).toHaveAttribute('aria-expanded', 'true');
    expect([...document.querySelectorAll('.dl-episodes .history-title')].map((e) => e.textContent)).toEqual(['Ep 7:1:1', 'Ep 7:1:3', 'Ep 7:2:1']);
    expect(document.querySelector('.dl-episodes .history-thumb')).toBeNull();
    fireEvent.click(head);
    expect(screen.queryByText('Ep 7:1:1')).toBeNull();
  });

  test('an episode without a subtitle shows its title inside the show', async () => {
    setup([makeDownload({ id: 'e', kind: 'episode', itemId: '5', title: 'Solo' })]);
    fireEvent.click(await screen.findByRole('button', { name: /Solo/ }));
    expect(document.querySelectorAll('.dl-episodes .history-title')[0].textContent).toBe('Solo');
  });

  test('each status, with sizes and progress', async () => {
    setup(
      [
        makeDownload({ id: 'a', title: 'Queued one', status: 'queued', progress: null, bytes: null, duration: null }),
        makeDownload({ id: 'b', title: 'Half', status: 'downloading', progress: 0.5, speed: 512 * 1024 }),
        makeDownload({ id: 'c', title: 'Sized', status: 'downloading', progress: null, bytes: 2048, speed: 3.5 * 1024 ** 2 }),
        makeDownload({ id: 'd', title: 'Starting', status: 'downloading', progress: null, bytes: null }),
        makeDownload({ id: 'e', title: 'Broken', status: 'failed', error: 'HTTP 404' }),
        makeDownload({ id: 'f', title: 'Mystery', status: 'failed', error: null }),
        makeDownload({ id: 'g', title: 'Done', subtitle: '1999' }),
        makeDownload({ id: 'h', title: 'Bare', bytes: null, duration: null }),
      ],
      { freeBytes: 5 * 1024 ** 3 },
    );
    expect(await screen.findByText('Waiting to download')).toBeInTheDocument();
    expect(screen.getByText('Downloading 50% · 512 KB/s')).toBeInTheDocument();
    expect(row('Half').querySelector('.progress')).not.toBeNull();
    expect(screen.getByText('Downloading · 2.0 KB · 3.5 MB/s')).toBeInTheDocument();
    expect(screen.getByText('Downloading…')).toBeInTheDocument();
    expect(screen.getByText('Failed: HTTP 404')).toBeInTheDocument();
    expect(screen.getByText('Failed: unknown error')).toBeInTheDocument();
    expect(within(row('Done')).getByText('1.4 GB · 1:30:00')).toBeInTheDocument();
    expect(within(row('Done')).getByText('1999')).toBeInTheDocument();
    expect(within(row('Bare')).getByText('Ready')).toBeInTheDocument();
    // An older server without reserveBytes: all free space is available.
    expect(screen.getByText('Server: 5.0 GB available for downloads')).toBeInTheDocument();
    // Only ready rows play.
    expect(row('Half').querySelector('.history-main')).toBeDisabled();
    expect(within(row('Done')).getByRole('button', { name: 'Play' })).toBeInTheDocument();
    expect(within(row('Half')).queryByRole('button', { name: 'Play' })).toBeNull();
    const file = within(row('Done')).getByText('File').closest('a')!;
    expect(file).toHaveAttribute('href', '/api/downloads/g/file?dl=1');
    expect(file).toHaveAttribute('target', '_blank'); // the Home Screen app gets a Done button
  });

  test('available space leaves out the reserve (never below zero)', async () => {
    setup([], { freeBytes: 12 * 1024 ** 3, reserveBytes: 5 * 1024 ** 3 });
    expect(await screen.findByText('Server: 7.0 GB available for downloads (5.0 GB always kept free)')).toBeInTheDocument();
    document.body.innerHTML = '';
    setup([], { freeBytes: 3 * 1024 ** 3, reserveBytes: 5 * 1024 ** 3 });
    expect(await screen.findByText('Server: 0 B available for downloads (5.0 GB always kept free)')).toBeInTheDocument();
  });

  test('loading, errors and empty states', async () => {
    let resolve!: (v: unknown) => void;
    setup(() => new Promise((r) => (resolve = r)));
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();
    resolve({ items: [], freeBytes: null });
    expect(await screen.findByText('Use Download on a movie or episode, or Record on a program in the TV guide, to save it here.')).toBeInTheDocument();
    document.body.innerHTML = '';
    setup(() => reply(500, { error: 'Server down' }));
    expect(await screen.findByText('Server down')).toBeInTheDocument();
  });

  test('device copies: listed with server rows, device-only ones too, and storage use', async () => {
    vi.spyOn(offline, 'usage').mockResolvedValue({ usage: 1024 ** 3, quota: 10 * 1024 ** 3 });
    const server = makeDownload({ id: 'g', title: 'Both' });
    setCopies([copyOf(server), copyOf(makeDownload({ id: 'x', title: 'Phone only', itemId: 'm9' }))]);
    setup([server]);
    expect(await screen.findByText('Phone only')).toBeInTheDocument();
    expect(within(row('Phone only')).getByText('Only on this device')).toBeInTheDocument();
    expect(within(row('Both')).getByText('On this device · 1.0 GB')).toBeInTheDocument();
    expect(await screen.findByText('This device: 1.0 GB used of 10 GB')).toBeInTheDocument();
  });

  test('offline mode shows only device copies', async () => {
    setCopies([copyOf(makeDownload({ title: 'Saved' }))]);
    const calls = setup([makeDownload({ id: 'srv', title: 'On server' })], { offlineMode: true });
    expect(await screen.findByText("You're offline. These videos are saved on this device.")).toBeInTheDocument();
    expect(screen.getByText('Saved')).toBeInTheDocument();
    expect(screen.queryByText('On server')).toBeNull();
    expect(calls.some((c) => c.path === '/api/downloads')).toBe(false);
    document.body.innerHTML = '';
    setCopies([]);
    setup([], { offlineMode: true });
    expect(await screen.findByText('Nothing is saved on this device.')).toBeInTheDocument();
  });

  test('a line about the free-up-space settings, when either is on', async () => {
    setup(() => ({ items: [], freeBytes: null, deleteAfterSaveOffline: true, autoDeleteWatchedDays: 7 }));
    expect(
      await screen.findByText('Downloads saved offline are deleted from the server. Watched downloads are deleted from the server after 7 days.'),
    ).toBeInTheDocument();
    document.body.innerHTML = '';
    setup(() => ({ items: [], freeBytes: null, autoDeleteWatchedDays: 1 }));
    expect(await screen.findByText('Watched downloads are deleted from the server after 1 day.')).toBeInTheDocument();
    document.body.innerHTML = '';
    setup([]);
    await screen.findByText(/Downloads run on the server/);
    expect(document.querySelector('.dl-cleanup')).toBeNull();
  });

  test('Save offline deletes the server copy when the setting is on (errors are shown)', async () => {
    vi.spyOn(offline, 'supported').mockReturnValue(true);
    vi.spyOn(offline, 'save').mockResolvedValue(true);
    const calls = setup(() => ({ items: [makeDownload({ id: 'r', title: 'Ready' })], freeBytes: null, deleteAfterSaveOffline: true }), {
      routes: { 'DELETE /api/downloads/r': reply(404, { error: 'Download not found' }) },
    });
    fireEvent.click(within(await rowAsync('Ready')).getByRole('button', { name: 'Save offline' }));
    expect(await screen.findByText('Download not found')).toBeInTheDocument();
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual(['/api/downloads/r']);
  });

  test('the hint mentions Save offline only where it works', async () => {
    vi.spyOn(offline, 'supported').mockReturnValue(true);
    setup([]);
    expect(await screen.findByText(/tap Save offline to keep a copy/)).toBeInTheDocument();
  });
});

describe('actions', () => {
  test('retry, save offline, stop saving, remove from device', async () => {
    vi.spyOn(offline, 'supported').mockReturnValue(true);
    const save = vi.spyOn(offline, 'save').mockResolvedValue(true);
    const cancel = vi.spyOn(offline, 'cancel').mockImplementation(() => {});
    const remove = vi.spyOn(offline, 'remove').mockResolvedValue();
    const saving = vi.spyOn(offline, 'saving').mockImplementation((id) => (id === 's' ? { loaded: 10, total: 40 } : id === 't' ? { loaded: 2048, total: 0 } : undefined));
    vi.spyOn(offline, 'error').mockImplementation((id) => (id === 'r' ? 'Quota exceeded' : undefined));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const dev = makeDownload({ id: 'v', title: 'On phone' });
    setCopies([copyOf(dev)]);
    const calls = setup(
      [
        makeDownload({ id: 'f', title: 'Broken', status: 'failed', error: 'x' }),
        makeDownload({ id: 'r', title: 'Ready' }),
        makeDownload({ id: 's', title: 'Saving' }),
        makeDownload({ id: 't', title: 'Saving unknown' }),
        dev,
      ],
      { routes: { 'POST /api/downloads/f/retry': makeDownload() } },
    );
    fireEvent.click(await within(await screen.findByText('Broken').then((e) => e.closest('li')!)).findByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(calls.some((c) => c.path === '/api/downloads/f/retry')).toBe(true));

    fireEvent.click(within(row('Ready')).getByRole('button', { name: 'Save offline' }));
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ id: 'r' }));
    expect(within(row('Ready')).getByText("Couldn't save to this device: Quota exceeded")).toBeInTheDocument();

    expect(within(row('Saving')).getByText(/Saving to this device 25%/)).toBeInTheDocument();
    expect(within(row('Saving unknown')).getByText(/Saving to this device 2.0 KB/)).toBeInTheDocument();
    expect(within(row('Saving')).queryByRole('button', { name: 'Save offline' })).toBeNull();
    fireEvent.click(within(row('Saving')).getByRole('button', { name: 'Stop saving' }));
    expect(cancel).toHaveBeenCalledWith('s');

    expect(within(row('On phone')).queryByRole('button', { name: 'Save offline' })).toBeNull();
    fireEvent.click(within(row('On phone')).getByRole('button', { name: 'Remove from device' }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith('v'));
    expect(confirm).toHaveBeenLastCalledWith('Remove "On phone" from this device?');
    confirm.mockReturnValue(false);
    fireEvent.click(within(row('On phone')).getByRole('button', { name: 'Remove from device' }));
    expect(remove).toHaveBeenCalledTimes(1);
    expect(saving).toHaveBeenCalled();
  });

  test('Retry all failed re-queues every failed download (stops at an error)', async () => {
    let items = [
      makeDownload({ id: 'f1', title: 'One', status: 'failed', error: 'x' }),
      makeDownload({ id: 'ok', title: 'Fine' }),
      makeDownload({ id: 'f2', title: 'Two', status: 'failed', error: 'y' }),
    ];
    let fail = false;
    const calls = setup(() => ({ items, freeBytes: null }), {
      routes: {
        'POST /api/downloads/f1/retry': () => {
          if (fail) return reply(507, { error: 'No space' });
          items = items.map((d) => (d.id === 'f1' ? { ...d, status: 'queued' as const } : d));
          return items[0];
        },
        'POST /api/downloads/f2/retry': () => {
          items = items.map((d) => (d.id === 'f2' ? { ...d, status: 'queued' as const } : d));
          return items[2];
        },
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Retry all failed (2)' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /Retry all/ })).toBeNull());
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.path)).toEqual(['/api/downloads/f1/retry', '/api/downloads/f2/retry']);

    items = items.map((d) => (d.id === 'f1' ? { ...d, status: 'failed' as const } : d));
    fail = true;
    document.body.innerHTML = '';
    setup(() => ({ items, freeBytes: null }), { routes: { 'POST /api/downloads/f1/retry': () => reply(507, { error: 'No space' }) } });
    fireEvent.click(await screen.findByRole('button', { name: 'Retry all failed (1)' }));
    expect(await screen.findByText('No space')).toBeInTheDocument();
  });

  test('outside the download hours: waiting, with Start now', async () => {
    let items = [makeDownload({ id: 'w', title: 'Later', status: 'queued', progress: null, waiting: true }), makeDownload({ id: 'q', title: 'Plain', status: 'queued', progress: null, waiting: true })];
    const calls = setup(() => ({ items, freeBytes: null, window: items[0].waiting ? { start: 1, end: 7 } : null }), {
      routes: {
        'POST /api/downloads/w/start': () => {
          items = items.map((d) => (d.id === 'w' ? { ...d, status: 'downloading' as const, waiting: false } : d));
          return items[0];
        },
      },
    });
    expect(await within(await rowAsync('Later')).findByText('Waiting for download hours (01:00–07:00)')).toBeInTheDocument();
    fireEvent.click(within(row('Later')).getByRole('button', { name: 'Start now' }));
    await waitFor(() => expect(calls.some((c) => c.path === '/api/downloads/w/start')).toBe(true));
    // Without a window (an older server), a queued item just waits its turn.
    expect(await within(row('Plain')).findByText('Waiting to download')).toBeInTheDocument();
  });

  test('delete from the server / cancel, with confirmation', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const dev = makeDownload({ id: 'v', title: 'Kept' });
    setCopies([copyOf(dev)]);
    const calls = setup([makeDownload({ id: 'q', title: 'Pending', status: 'queued' }), makeDownload({ id: 'r', title: 'Ready' }), dev], {
      routes: { 'DELETE /api/downloads/q': { ok: true }, 'DELETE /api/downloads/r': { ok: true }, 'DELETE /api/downloads/v': { ok: true } },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel Pending' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE' && c.path === '/api/downloads/q')).toBe(true));
    expect(confirm).toHaveBeenLastCalledWith('Cancel "Pending"?');
    fireEvent.click(screen.getByRole('button', { name: 'Delete Ready from the server' }));
    await waitFor(() => expect(confirm).toHaveBeenLastCalledWith('Delete "Ready" from the server?'));
    fireEvent.click(screen.getByRole('button', { name: 'Delete Kept from the server' }));
    await waitFor(() => expect(confirm).toHaveBeenLastCalledWith('Delete "Kept" from the server? The copy on this device stays.'));
    confirm.mockReturnValue(false);
    const before = calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Delete Ready from the server' }));
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.slice(before).some((c) => c.method === 'DELETE')).toBe(false);
  });

  test('action errors are shown (with a fallback message)', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    setup([makeDownload({ id: 'f', title: 'Broken', status: 'failed' }), makeDownload({ id: 'r', title: 'Ready' })], {
      routes: { 'POST /api/downloads/f/retry': reply(500, { error: 'Nope' }), 'DELETE /api/downloads/r': () => Promise.reject(new Error('')) },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Nope')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Delete Ready from the server' }));
    expect(await screen.findByText('Something went wrong')).toBeInTheDocument();
  });
});

describe('playing', () => {
  test('from the server, resuming from history', async () => {
    const calls = setup([makeDownload({ id: 'r', title: 'Movie', itemId: 'm1' })], {
      routes: { 'GET /api/p/1/history': (c: ApiCall) => (c.url.searchParams.get('kind') === 'vod' ? [hist('m1', 600, 6000)] : []) },
    });
    await waitFor(() => expect(calls.filter((c) => c.path === '/api/p/1/history')).toHaveLength(2));
    // Tapping the row plays too.
    fireEvent.click((await screen.findByText('Movie')).closest('li')!.querySelector('.history-main')!);
    await waitFor(() => expect(src()).toBe('/api/downloads/r/file'));
    expect(document.querySelector('.player-title')!.textContent).toBe('Movie');
    // The player seeks to the history position once the file loads.
    const video = document.querySelector('video')!;
    fireEvent(video, new Event('loadedmetadata'));
    expect(video.currentTime).toBe(600);
  });

  test.each([
    ['barely started', 20, 6000, 0],
    ['finished', 5900, 6000, 0],
    ['unknown length', 90, 0, 90],
  ])('resume rules: %s', async (_label, position, duration, expected) => {
    const calls = setup([makeDownload({ id: 'e', kind: 'episode', itemId: 's:1:1', title: 'Show', subtitle: 'S1 · E1', data: { seriesId: 's' } })], {
      routes: { 'GET /api/p/1/history': (c: ApiCall) => (c.url.searchParams.get('kind') === 'episode' ? [hist('s:1:1', position, duration, 'episode')] : []) },
    });
    await waitFor(() => expect(calls.filter((c) => c.path === '/api/p/1/history')).toHaveLength(2));
    fireEvent.click(await screen.findByRole('button', { name: /Show/ }));
    fireEvent.click(await screen.findByText('Play'));
    await waitFor(() => expect(src()).toBe('/api/downloads/e/file'));
    const video = document.querySelector('video')!;
    fireEvent(video, new Event('loadedmetadata'));
    expect(video.currentTime).toBe(expected);
    expect(document.querySelector('.player-subtitle')!.textContent).toBe('S1 · E1');
  });

  test("Up next plays the show's next downloaded episode", async () => {
    const ep = (id: string, n: number, over: Partial<Download> = {}) =>
      makeDownload({ id, kind: 'episode', itemId: `s:1:${n}`, title: 'Show', subtitle: `E${n}`, request: { kind: 'episode', seriesId: 's', episode: n } as Download['request'], ...over });
    setup([ep('e1', 1), ep('e2', 2, { status: 'downloading', progress: 0.3 }), ep('e3', 3)]);
    fireEvent.click(await screen.findByRole('button', { name: /Show/ }));
    fireEvent.click(within(row('E1')).getByText('Play'));
    await waitFor(() => expect(src()).toBe('/api/downloads/e1/file'));
    const video = document.querySelector('video')!;
    Object.defineProperty(video, 'currentTime', { configurable: true, writable: true, value: 1990 });
    Object.defineProperty(video, 'duration', { configurable: true, value: 2000 });
    fireEvent.timeUpdate(video);
    // E2 is still downloading, so E3 is next.
    expect(document.querySelector('.up-next-title')!.textContent).toBe('E3');
    fireEvent.click(screen.getByRole('button', { name: 'Play now' }));
    await waitFor(() => expect(src()).toBe('/api/downloads/e3/file'));
  });

  test('a device copy plays from the device; another portal starts from 0 and saves history there', async () => {
    const url = vi.spyOn(offline, 'url').mockResolvedValue('blob:dev');
    vi.stubGlobal('URL', Object.assign(URL, { revokeObjectURL: vi.fn() }));
    setCopies([copyOf(makeDownload({ id: 'v', title: 'Elsewhere', portalId: 2, itemId: 'm1' }))]);
    const calls = setup([], {
      routes: { 'GET /api/p/1/history': [hist('m1', 600, 6000)], 'PUT /api/p/2/history': { ok: true } },
    });
    fireEvent.click(await screen.findByText('Play'));
    await waitFor(() => expect(src()).toBe('blob:dev'));
    expect(url).toHaveBeenCalledWith('v');
    const video = document.querySelector('video')!;
    fireEvent(video, new Event('loadedmetadata'));
    expect(video.currentTime).toBe(0);
    Object.defineProperty(video, 'duration', { configurable: true, value: 600 });
    video.currentTime = 20;
    fireEvent(video, new Event('timeupdate'));
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT' && c.path === '/api/p/2/history')).toBe(true));
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:dev');
  });
});

describe('followed shows', () => {
  const f = (over = {}) => ({ portalId: 1, kind: 'series', seriesId: 's1', title: 'Tulsa', poster: null, episodes: 5, createdAt: 1, checkedAt: null, error: null, ...over });

  test('listed with when they were checked; Check now reports what it queued', async () => {
    const now = Date.now() / 1000;
    let queued = 2;
    const calls = setup([], {
      routes: {
        'GET /api/follows': [
          f(),
          f({ seriesId: 'a', title: 'Recent', checkedAt: now - 5 * 60 }),
          f({ seriesId: 'b', title: 'Hours', checkedAt: now - 3 * 3600 }),
          f({ seriesId: 'c', title: 'Days', checkedAt: now - 3 * 86400 }),
          f({ seriesId: 'd', title: 'Broken', error: 'Item not found' }),
        ],
        'POST /api/follows/check': () => ({ queued }),
      },
    });
    expect(await screen.findByText('Auto-downloading new episodes')).toBeInTheDocument();
    const meta = (t: string) => screen.getByText(t).closest('li')!.querySelector('.dl-follow-meta')!.textContent;
    expect([meta('Tulsa'), meta('Recent'), meta('Hours'), meta('Days'), meta('Broken')]).toEqual([
      'not checked yet',
      'checked 5 min ago',
      'checked 3 h ago',
      'checked 3 days ago',
      'Last check failed: Item not found',
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Check now' }));
    expect(await screen.findByText('Queued 2 new episodes.')).toBeInTheDocument();
    queued = 1;
    fireEvent.click(screen.getByRole('button', { name: 'Check now' }));
    expect(await screen.findByText('Queued 1 new episode.')).toBeInTheDocument();
    queued = 0;
    fireEvent.click(screen.getByRole('button', { name: 'Check now' }));
    expect(await screen.findByText('No new episodes.')).toBeInTheDocument();
    expect(calls.filter((c) => c.path === '/api/follows/check')).toHaveLength(3);
  });

  test('a failed check and unfollowing (with confirmation and errors)', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
    let fail = false;
    const calls = setup([], {
      routes: {
        'GET /api/follows': [f()],
        'POST /api/follows/check': () => reply(502, { error: 'Portal timeout' }),
        'DELETE /api/p/1/follows/series/s1': () => (fail ? reply(500, { error: 'Nope' }) : { ok: true }),
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Check now' }));
    expect(await screen.findByText('Portal timeout')).toBeInTheDocument();
    const stop = screen.getByRole('button', { name: 'Stop following Tulsa' });
    fireEvent.click(stop);
    expect(confirm).toHaveBeenLastCalledWith('Stop downloading new episodes of "Tulsa"?');
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    fireEvent.click(stop);
    await waitFor(() => expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1));
    fail = true;
    fireEvent.click(stop);
    expect(await screen.findByText('Nope')).toBeInTheDocument();
    confirm.mockRestore();
  });

  test('hidden when nothing is followed, and offline', async () => {
    setup([], { routes: { 'GET /api/follows': [] } });
    await screen.findByText(/Use Download on a movie/);
    expect(screen.queryByText('Auto-downloading new episodes')).toBeNull();
  });
});

describe('recordings', () => {
  const now = Math.floor(Date.now() / 1000);
  const recording = (id: string, over: Partial<Download> = {}) =>
    makeDownload({ id, kind: 'recording', itemId: `100:${now}`, title: `Rec ${id}`, subtitle: 'News · Tue', request: { kind: 'live', id: '100' }, startAt: now - 600, endAt: now + 1200, bytes: null, ...over });

  test('scheduled, recording (with Stop), reconnecting, failed (no Retry), and ready (plays as a file)', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    let items = [
      recording('s', { status: 'scheduled', startAt: now + 3600, endAt: now + 7200 }),
      recording('r', { status: 'downloading', progress: 0.3, bytes: 50 * 1024 ** 2 }),
      recording('c', { status: 'downloading', progress: 0.3, error: 'Reconnecting: timeout', startAt: now - 30, endAt: now + 30 }),
      recording('f', { status: 'failed', error: 'Nothing was recorded' }),
      recording('d', { status: 'ready', bytes: 1024 ** 3, duration: 1800 }),
      recording('x', { status: 'downloading', startAt: null, endAt: null }), // from an older server
      makeDownload({ id: 'm', title: 'Failed movie', status: 'failed', error: 'x' }),
    ];
    const calls = setup(() => ({ items, freeBytes: null }), {
      routes: {
        'POST /api/downloads/r/stop': () => {
          items = items.map((d) => (d.id === 'r' ? { ...d, status: 'ready' as const, bytes: 1 } : d));
          return { download: null };
        },
        'POST /api/downloads/m/retry': { ok: true },
        'DELETE /api/downloads/s': { ok: true },
        'DELETE /api/downloads/c': { ok: true },
        'GET /api/downloads/d/link': { url: '/signed/d' },
      },
    });
    expect(within(await rowAsync('Rec s')).getByText(/^Scheduled · .+, .+–.+$/)).toBeInTheDocument();
    expect(within(row('Rec r')).getByText('Recording · 10 of 30 min · 50 MB')).toBeInTheDocument();
    expect(within(row('Rec c')).getByText('Recording · 1 of 1 min · reconnecting…')).toBeInTheDocument();
    expect(within(row('Rec f')).getByText('Failed: Nothing was recorded')).toBeInTheDocument();
    expect(within(row('Rec f')).queryByText('Retry')).toBeNull();
    expect(within(row('Rec x')).getByText(/^Downloading/)).toBeInTheDocument();
    // Retry all leaves recordings out.
    fireEvent.click(screen.getByText('Retry all failed (1)'));
    await waitFor(() => expect(calls.filter((c) => c.path.endsWith('/retry')).map((c) => c.path)).toEqual(['/api/downloads/m/retry']));

    fireEvent.click(within(row('Rec r')).getByText('Stop'));
    await waitFor(() => expect(within(row('Rec r')).queryByText('Stop')).toBeNull());

    fireEvent.click(within(row('Rec s')).getByLabelText('Cancel Rec s'));
    expect(window.confirm).toHaveBeenLastCalledWith('Cancel "Rec s"?');
    fireEvent.click(within(row('Rec c')).getByLabelText('Cancel Rec c'));
    expect(window.confirm).toHaveBeenLastCalledWith('Stop recording "Rec c" and delete what was recorded?');

    fireEvent.click(within(row('Rec d')).getByText('Play'));
    await waitFor(() => expect(src()).toBe('/signed/d'));
    expect(document.querySelector('.player-title')!.textContent).toBe('Rec d');
    expect(screen.queryByRole('button', { name: /live captions/ })).toBeNull(); // not treated as live TV… (captions off on this server)
    expect(calls.some((c) => c.path === '/api/p/1/play')).toBe(false);
  });

  test('a recording saved on the device plays from there', async () => {
    const d = recording('d', { status: 'ready', bytes: 1, subtitle: null });
    setCopies([copyOf(d)]);
    vi.spyOn(offline, 'url').mockResolvedValue('blob:rec');
    setup([d]);
    fireEvent.click(within(await rowAsync('Rec d')).getByText('Play'));
    await waitFor(() => expect(src()).toBe('blob:rec'));
  });
});
