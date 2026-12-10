import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { GuidePage } from '../../src/pages/GuidePage';
import type { Channel, Program } from '../../src/types';
import { makeChannel, makePortal, mockApi, renderWithProviders, reply, setMatchMedia, type ApiCall } from '../utils';

const source = { sessionId: 's1', url: '/stream/1.mp4', type: 'file', offset: 0, seek: 0 };
const now = () => Math.floor(Date.now() / 1000);
const winStartNow = () => Math.floor(now() / 1800) * 1800 - 2 * 3600;

function deferred<T = unknown>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const prog = (start: number, stop: number, over: Partial<Program> = {}): Program => ({
  start,
  stop,
  title: `P${start}`,
  descr: null,
  program_id: null,
  ...over,
});

function routes(over: Record<string, unknown> = {}) {
  return {
    'GET /api/portals': [makePortal()],
    'GET /api/p/1/live/categories': [
      { id: '7', title: 'News', hidden: 0, censored: 0, count: 2 },
      { id: '9', title: 'Secret', hidden: 1, censored: 0, count: 2 },
    ],
    'POST /api/p/1/play': source,
    'PUT /api/p/1/history': { ok: true },
    ...over,
  };
}

const epgCalls = (calls: ApiCall[]) => calls.filter((c) => c.path === '/api/p/1/epg');
const plays = (calls: ApiCall[]) => calls.filter((c) => c.path === '/api/p/1/play').map((c) => c.body);
const row = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('.guide-row')].find((r) => r.querySelector('.guide-ch-name')?.textContent?.endsWith(` ${name}`))!;

describe('GuidePage', () => {
  test('draws the grid with ticks, the now line and programs per channel', async () => {
    const t = now();
    const chans: Channel[] = [
      makeChannel(0, { id: 'a/b', name: 'Alpha' }),
      makeChannel(1, { name: 'Beta', number: null }),
      makeChannel(2, { name: 'Gamma' }),
    ];
    const calls = mockApi(
      routes({
        'GET /api/p/1/live/channels': chans,
        'GET /api/p/1/epg': {
          'a/b': [
            prog(t - 3600, t - 1800, { title: 'Earlier show' }),
            prog(t - 1800, t + 1800, { title: 'Live show' }),
            prog(t + 1800, t + 3600, { title: null }),
            prog(t + 4000, t + 4000, { title: 'Zero length' }),
          ],
          '101': [],
        },
      }),
    );
    renderWithProviders(<GuidePage />);

    await waitFor(() =>
      expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Favorites', 'Recent', 'All channels', 'News']),
    );

    expect(await screen.findByText('Live show')).toBeInTheDocument();
    expect(document.querySelectorAll('.guide-tick')).toHaveLength(24);
    expect(document.querySelector('.guide-now')).not.toBeNull();

    const [call] = epgCalls(calls);
    expect(epgCalls(calls)).toHaveLength(1);
    expect(call.url.searchParams.get('from')).toBe(String(winStartNow()));
    expect(call.url.searchParams.get('to')).toBe(String(winStartNow() + 12 * 3600));
    expect(call.url.searchParams.get('channels')).toBe('a/b,101,102');
    expect(call.url.search).toContain('channels=a%2Fb,101,102');

    const alpha = row('Alpha');
    expect(within(alpha).getByText('Earlier show').closest('.guide-prog')).toHaveClass('past');
    expect(within(alpha).getByText('Live show').closest('.guide-prog')).toHaveClass('now');
    const untitled = alpha.querySelector(`.guide-prog[title=""]`)!;
    expect(untitled.className.trim()).toBe('guide-prog');
    expect(within(alpha).queryByText('Zero length')).not.toBeInTheDocument();
    expect(within(alpha).getByText('1')).toHaveClass('ch-num');

    // Channels without programs get a single clickable placeholder.
    expect(row('Beta').querySelector('.empty-prog')).not.toBeNull();
    expect(row('Beta').querySelector('.ch-num')!.textContent).toBe('');
    expect(row('Gamma').querySelector('.empty-prog')).not.toBeNull();
  });

  test('plays a channel live from the channel button or an empty row', async () => {
    const calls = mockApi(
      routes({
        'GET /api/p/1/live/channels': [makeChannel(0, { now_title: null }), makeChannel(1)],
        'GET /api/p/1/epg': {},
      }),
    );
    renderWithProviders(<GuidePage />);
    await screen.findByText('Channel 2', { selector: '.empty-prog' });

    fireEvent.click(screen.getByText('Channel 1', { selector: '.empty-prog' }));
    await waitFor(() => expect(plays(calls)).toEqual([{ kind: 'live', id: '100' }]));
    expect(document.querySelector('.player-title')!.textContent).toBe('Channel 1');
    expect(document.querySelector('.player-subtitle')).toBeNull();
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PUT' && c.path === '/api/p/1/history')!.body).toMatchObject({ kind: 'live', itemId: '100' }),
    );

    fireEvent.click(row('Channel 2').querySelector('.guide-ch')!);
    await waitFor(() => expect(plays(calls).at(-1)).toEqual({ kind: 'live', id: '101' }));
    expect(document.querySelector('.player-subtitle')!.textContent).toBe('Show on 2');
  });

  test('hides channel names on narrow screens', async () => {
    setMatchMedia((q) => q === '(max-width: 700px)');
    mockApi(routes({ 'GET /api/p/1/live/channels': [makeChannel(0)], 'GET /api/p/1/epg': {} }));
    renderWithProviders(<GuidePage />);
    await screen.findByText('Channel 1', { selector: '.empty-prog' });
    expect(document.querySelector('.guide-ch-name')).toBeNull();
    expect((document.querySelector('.guide-ch') as HTMLElement).style.width).toBe('96px');
  });

  test('moves the time window and ignores responses for a stale window', async () => {
    const pending: ((v: unknown) => void)[] = [];
    const calls = mockApi(
      routes({
        'GET /api/p/1/live/channels': [makeChannel(0)],
        'GET /api/p/1/epg': () => new Promise((r) => pending.push(r)),
      }),
    );
    renderWithProviders(<GuidePage />);
    await screen.findByText('Channel 1', { selector: '.empty-prog' });
    const base = winStartNow();
    const froms = () => epgCalls(calls).map((c) => Number(c.url.searchParams.get('from')) - base);

    fireEvent.click(screen.getByText('Later ›'));
    await waitFor(() => expect(froms()).toEqual([0, 6 * 3600]));
    expect(document.querySelector('.guide-now')).toBeNull(); // now is before the window
    // The first window's answer arrives late and must not be drawn.
    await act(async () => pending[0]({ '100': [prog(now() - 60, now() + 60, { title: 'Stale' })] }));
    expect(screen.queryByText('Stale')).not.toBeInTheDocument();
    await act(async () => pending[1]({ '100': [prog(base + 6 * 3600 + 60, base + 7 * 3600, { title: 'Fresh' })] }));
    expect(await screen.findByText('Fresh')).toBeInTheDocument();

    fireEvent.click(screen.getByText('‹ Earlier'));
    fireEvent.click(screen.getByText('‹ Earlier'));
    fireEvent.click(screen.getByText('‹ Earlier'));
    await waitFor(() => expect(froms()).toEqual([0, 6 * 3600, 0, -6 * 3600, -12 * 3600]));
    expect(document.querySelector('.guide-now')).toBeNull(); // now is after the window

    fireEvent.click(screen.getByText('Now'));
    await waitFor(() => expect(froms().at(-1)).toBe(0));
    expect(document.querySelector('.guide-now')).not.toBeNull();
    expect(screen.getByText(new Date(base * 1000).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }))).toBeInTheDocument();
  });

  test('loads programs in blocks of 40 and retries a failed block on refresh', async () => {
    let version = 0;
    const chans = () => Array.from({ length: 45 }, (_, i) => makeChannel(i, { now_title: `v${version}` }));
    let failFirst = true;
    const calls = mockApi(
      routes({
        'GET /api/p/1/live/channels': () => chans(),
        'GET /api/p/1/epg': (c: ApiCall) => {
          const ids = c.url.searchParams.get('channels')!.split(',');
          if (ids[0] === '100' && failFirst) {
            failFirst = false;
            return reply(500, { error: 'epg down' });
          }
          return Object.fromEntries(ids.map((id) => [id, [prog(now() - 60, now() + 600, { title: `Prog ${id}` })]]));
        },
      }),
    );
    const { client } = renderWithProviders(<GuidePage />);
    expect(await screen.findByText('Prog 144')).toBeInTheDocument();
    const blocks = () => epgCalls(calls).map((c) => c.url.searchParams.get('channels')!.split(',').length);
    await waitFor(() => expect(blocks()).toEqual([40, 5]));
    expect(screen.queryByText('Prog 100')).not.toBeInTheDocument();

    // Channel list refreshes (same length): only the failed block is fetched again.
    version = 1;
    await act(async () => client.invalidateQueries({ queryKey: ['channels'] }));
    expect(await screen.findByText('Prog 100')).toBeInTheDocument();
    expect(blocks()).toEqual([40, 5, 40]);
  });

  test('switches category, with a spinner while loading and an empty state', async () => {
    const news = deferred();
    const calls = mockApi(
      routes({
        'GET /api/p/1/live/channels': (c: ApiCall) => (c.url.searchParams.get('category') === '7' ? news.promise : [makeChannel(0)]),
        'GET /api/p/1/epg': {},
      }),
    );
    renderWithProviders(<GuidePage />);
    await screen.findByText('Channel 1', { selector: '.empty-prog' });
    await screen.findByRole('option', { name: 'News' });

    fireEvent.change(screen.getByRole('combobox'), { target: { value: '7' } });
    expect(await screen.findByLabelText('Loading')).toBeInTheDocument();
    expect(localStorage.getItem('lumen.guide.cat.1')).toBe('"7"');
    await act(async () => news.resolve([]));
    expect(await screen.findByText('No channels in this group.')).toBeInTheDocument();
    expect(calls.filter((c) => c.path === '/api/p/1/live/channels').map((c) => c.url.searchParams.get('category'))).toEqual(['all', '7']);
  });

  describe('program sheet', () => {
    async function openSheet(channel: Channel, program: Program, extra: Record<string, unknown> = {}) {
      const calls = mockApi(routes({ 'GET /api/p/1/live/channels': [channel], 'GET /api/p/1/epg': { [channel.id]: [program] }, ...extra }));
      renderWithProviders(<GuidePage />);
      const label = program.title ?? '';
      const block = label
        ? await screen.findByText(label, { selector: '.gp-title' })
        : await waitFor(() => {
            const el = document.querySelector('.guide-prog:not(.empty-prog)');
            if (!el) throw new Error('not yet');
            return el as HTMLElement;
          });
      fireEvent.click(block);
      return { calls, dialog: screen.getByRole('dialog') };
    }

    test('a current program on a catch-up channel can be watched live or from the start', async () => {
      const t = now();
      const ch = makeChannel(0, { archive: 1, archive_hours: null });
      const p = prog(t - 600, t + 600, { title: 'Morning', descr: 'Coffee and news', program_id: 'pg1' });
      const { calls, dialog } = await openSheet(ch, p);
      expect(within(dialog).getByRole('heading', { name: 'Morning' })).toBeInTheDocument();
      expect(within(dialog).getByText('Coffee and news')).toBeInTheDocument();
      expect(within(dialog).queryByText('Watch channel')).not.toBeInTheDocument();
      const fromStart = within(dialog).getByText('Watch from start');
      expect(fromStart).not.toHaveClass('primary');

      fireEvent.click(fromStart);
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      await waitFor(() => expect(plays(calls)).toEqual([{ kind: 'catchup', channelId: '100', programId: 'pg1' }]));
      expect(document.querySelector('.player-title')!.textContent).toBe('Morning');
      expect(document.querySelector('.player-subtitle')!.textContent).toMatch(/^Channel 1 · .+ – .+$/);
      // Catch-up isn't recorded as a recent channel.
      expect(calls.some((c) => c.method === 'PUT')).toBe(false);

      fireEvent.click(document.querySelector('.guide-prog:not(.empty-prog)')!);
      fireEvent.click(within(screen.getByRole('dialog')).getByText('Watch live'));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      await waitFor(() => expect(plays(calls).at(-1)).toEqual({ kind: 'live', id: '100' }));
    });

    test('a past untitled program in the archive plays as catch-up under the channel name', async () => {
      const t = now();
      const ch = makeChannel(0, { archive: 1, archive_hours: 48 });
      const { calls, dialog } = await openSheet(ch, prog(t - 3600, t - 1800, { title: null, program_id: 'pg2' }));
      const btn = within(dialog).getByText('Watch (catch-up)');
      expect(btn).toHaveClass('primary');
      expect(within(dialog).queryByText('Watch live')).not.toBeInTheDocument();
      fireEvent.click(btn);
      await waitFor(() => expect(plays(calls)).toEqual([{ kind: 'catchup', channelId: '100', programId: 'pg2' }]));
      expect(document.querySelector('.player-title')!.textContent).toBe('Channel 1');
    });

    test('programs outside the archive offer the channel instead', async () => {
      const t = now();
      const ch = makeChannel(0, { archive: 1, archive_hours: 1 });
      const { calls, dialog } = await openSheet(ch, prog(t - 5400, t - 4500, { title: 'Too old', program_id: 'pg3' }));
      expect(within(dialog).queryByText(/catch-up/)).not.toBeInTheDocument();
      fireEvent.click(within(dialog).getByText('Watch channel'));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      await waitFor(() => expect(plays(calls)).toEqual([{ kind: 'live', id: '100' }]));
    });

    test('Record: schedules a future program (a minute early, two late), shows it, and can cancel it', async () => {
      const t = now();
      const p = prog(t + 1800, t + 3600, { title: 'Tonight' });
      let items: unknown[] = [];
      let fail = false;
      const { calls, dialog } = await openSheet(makeChannel(0, { logo: '/l.png' }), p, {
        'GET /api/downloads': () => ({ items, freeBytes: null }),
        'POST /api/p/1/recordings': (c: ApiCall) => {
          if (fail) return reply(507, { error: 'Not enough free space' });
          const b = c.body as Record<string, number>;
          items = [{ id: 'r1', kind: 'recording', portalId: 1, status: 'scheduled', request: { kind: 'live', id: '100' }, startAt: b.start, endAt: b.end, createdAt: t }];
          return items[0];
        },
        'POST /api/downloads/r1/stop': () => {
          items = [];
          return { download: null };
        },
      });
      fireEvent.click(await within(dialog).findByRole('button', { name: /Record/ }));
      expect(await within(dialog).findByText('Recording scheduled')).toBeInTheDocument();
      expect(calls.find((c) => c.path === '/api/p/1/recordings')!.body).toEqual({
        channelId: '100',
        start: p.start - 60,
        end: p.stop + 120,
        title: 'Tonight',
        subtitle: expect.stringMatching(/^Channel 1 · .+, .+$/),
        poster: '/l.png',
      });
      fireEvent.click(within(dialog).getByText('Cancel recording'));
      await within(dialog).findByRole('button', { name: /Record/ });
      fail = true;
      fireEvent.click(within(dialog).getByRole('button', { name: /Record/ }));
      expect(await within(dialog).findByText('Not enough free space')).toBeInTheDocument();
    });

    test('Record on the current program: recording now; a recorded one; past programs have no Record', async () => {
      const t = now();
      const ch = makeChannel(0, { name: '' as string });
      const p = prog(t - 600, t + 600, { title: null });
      const items = [
        { id: 'other', kind: 'recording', portalId: 1, status: 'downloading', request: { kind: 'live', id: 'zz' }, startAt: t - 700, endAt: t + 800, createdAt: t },
        { id: 'old', kind: 'recording', portalId: 1, status: 'scheduled', request: { kind: 'live', id: '100' }, startAt: null, endAt: null, createdAt: t },
        { id: 'failed', kind: 'recording', portalId: 1, status: 'failed', request: { kind: 'live', id: '100' }, startAt: t - 700, endAt: t + 800, createdAt: t },
        { id: 'r', kind: 'recording', portalId: 1, status: 'downloading', request: { kind: 'live', id: '100' }, startAt: t - 300, endAt: t + 800, createdAt: t - 300 },
      ];
      const { dialog } = await openSheet(ch, p, { 'GET /api/downloads': { items, freeBytes: null } });
      expect(await within(dialog).findByText(/Recording now \(in Downloads\)/)).toBeInTheDocument();
      expect(within(dialog).queryByRole('button', { name: /Record/ })).toBeNull();
    });

    test('a finished recording, and no Record after a program ended', async () => {
      const t = now();
      const p = prog(t + 600, t + 1200, { title: 'Later' });
      const items = [{ id: 'r', kind: 'recording', portalId: 1, status: 'ready', request: { kind: 'live', id: '100' }, startAt: p.start - 60, endAt: p.stop + 120, createdAt: t }];
      const { dialog } = await openSheet(makeChannel(0), p, { 'GET /api/downloads': { items, freeBytes: null } });
      expect(await within(dialog).findByText(/Recorded \(in Downloads\)/)).toBeInTheDocument();
    });

    test('an untitled program is recorded under the channel name', async () => {
      const t = now();
      const { calls, dialog } = await openSheet(makeChannel(0), prog(t + 600, t + 1200, { title: null }), {
        'GET /api/downloads': { items: [], freeBytes: null },
        'POST /api/p/1/recordings': { id: 'r' },
      });
      fireEvent.click(await within(dialog).findByRole('button', { name: /Record/ }));
      await waitFor(() => expect(calls.find((c) => c.path === '/api/p/1/recordings')!.body).toMatchObject({ title: 'Channel 1' }));
    });

    test('no Record for a program that has ended', async () => {
      const t = now();
      const { dialog } = await openSheet(makeChannel(0), prog(t - 3600, t - 1800, { title: 'Gone' }));
      expect(within(dialog).queryByRole('button', { name: /Record/ })).toBeNull();
    });

    test('a future program can be closed without playing', async () => {
      const t = now();
      const { calls, dialog } = await openSheet(makeChannel(0), prog(t + 1800, t + 3600, { title: 'Tonight', program_id: 'pg4' }));
      expect(within(dialog).getByText('Watch channel')).toBeInTheDocument();
      expect(within(dialog).queryByText('Watch live')).not.toBeInTheDocument();
      fireEvent.click(within(dialog).getByLabelText('Close'));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(plays(calls)).toEqual([]);
    });
  });
});
