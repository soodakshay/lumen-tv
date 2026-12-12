import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { SettingsPage } from '../../src/pages/SettingsPage';
import type { Portal } from '../../src/types';
import { idleSync, makePortal, mockApi, newQueryClient, renderWithProviders, reply, type ApiCall } from '../utils';

const now = () => Math.floor(Date.now() / 1000);

function setup({ portals = [makePortal()] as Portal[], routes = {} as Record<string, unknown> } = {}) {
  const calls = mockApi({
    'GET /api/portals': portals,
    'GET /api/status': { ffmpeg: true, settings: { epgHours: 48 } },
    'GET /api/auth': { required: false, ok: true },
    'POST /api/portals/1/sync': { ok: true },
    'POST /api/portals/2/sync': { ok: true },
    ...routes,
  });
  const client = newQueryClient();
  client.setQueryData(['portals'], portals);
  const r = renderWithProviders(<SettingsPage />, { route: '/settings', path: '/settings', client });
  return { calls, ...r };
}

const card = (name: string) => screen.getByText(name, { selector: '.pc-name', exact: false }).closest('.portal-card') as HTMLElement;
const count = (calls: ApiCall[], method: string, path: string) => calls.filter((c) => c.method === method && c.path === path).length;

describe('SettingsPage', () => {
  test('lists portals with their expiry and sync status', () => {
    const t = now();
    setup({
      portals: [
        makePortal({ id: 1, name: 'One', expiry: null, last_sync_at: null, last_epg_at: t - 10 }),
        makePortal({ id: 2, name: 'Two', last_sync_at: t - 120, last_epg_at: t - 3 * 3600 }),
        makePortal({ id: 3, name: 'Three', sync: { ...idleSync, running: true, stage: 'live', progress: 40 } }),
        makePortal({ id: 4, name: 'Four', sync: { ...idleSync, running: true, stage: 'vod', progress: null } }),
        makePortal({ id: 5, name: 'Five', sync: { ...idleSync, error: 'Bad MAC' } }),
        makePortal({ id: 6, name: 'Six', last_sync_at: t - 5 * 86400, last_epg_at: t - 47 * 3600 }),
      ],
    });
    expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument();
    expect(card('One')).toHaveClass('current');
    expect(within(card('One')).getByText('Active')).toHaveClass('pill');
    expect(within(card('One')).queryByRole('button', { name: 'Use' })).not.toBeInTheDocument();
    expect(within(card('One')).getByText('MAC 00:1A:79:AA:BB:CC')).toBeInTheDocument();
    expect(within(card('One')).getByText('Synced never · Guide just now')).toBeInTheDocument();

    expect(within(card('Two')).queryByText('Active')).not.toBeInTheDocument();
    expect(within(card('Two')).getByText('MAC 00:1A:79:AA:BB:CC · Expires 2027-01-31')).toBeInTheDocument();
    expect(within(card('Two')).getByText('Synced 2 min ago · Guide 3 h ago')).toBeInTheDocument();
    expect(within(card('Three')).getByText('Syncing: live (40%)')).toHaveClass('syncing');
    expect(within(card('Four')).getByText('Syncing: vod…')).toBeInTheDocument();
    for (const name of ['Sync now', 'Update guide', 'Full library sync']) {
      expect(within(card('Three')).getByRole('button', { name })).toBeDisabled();
      expect(within(card('Two')).getByRole('button', { name })).toBeEnabled();
    }
    expect(within(card('Five')).getByText('Last sync failed: Bad MAC')).toHaveClass('err');
    expect(within(card('Six')).getByText('Synced 5 days ago · Guide 47 h ago')).toBeInTheDocument();
  });

  test('switches the active portal', () => {
    setup({ portals: [makePortal({ id: 1, name: 'One' }), makePortal({ id: 2, name: 'Two' })] });
    fireEvent.click(within(card('Two')).getByRole('button', { name: 'Use' }));
    expect(localStorage.getItem('lumen.portal')).toBe('2');
    expect(card('Two')).toHaveClass('current');
    expect(within(card('One')).getByRole('button', { name: 'Use' })).toBeInTheDocument();
  });

  test('starts syncs and refreshes the portal list; failures are alerted', async () => {
    const alert = vi.fn();
    const confirm = vi.fn(() => false);
    vi.stubGlobal('alert', alert);
    vi.stubGlobal('confirm', confirm);
    const { calls } = setup({
      portals: [makePortal({ id: 1, name: 'One' }), makePortal({ id: 2, name: 'Two' })],
      routes: { 'POST /api/portals/2/sync': reply(409, { error: 'Already syncing' }) },
    });
    const syncBodies = (id: number) => calls.filter((c) => c.path === `/api/portals/${id}/sync`).map((c) => c.body);

    fireEvent.click(within(card('One')).getByRole('button', { name: 'Sync now' }));
    await waitFor(() => expect(count(calls, 'GET', '/api/portals')).toBe(1));
    fireEvent.click(within(card('One')).getByRole('button', { name: 'Update guide' }));
    await waitFor(() => expect(count(calls, 'GET', '/api/portals')).toBe(2));

    fireEvent.click(within(card('One')).getByRole('button', { name: 'Full library sync' }));
    expect(confirm).toHaveBeenCalledWith('Download every movie and series listing now? Large libraries can take a long time.');
    confirm.mockReturnValue(true);
    fireEvent.click(within(card('One')).getByRole('button', { name: 'Full library sync' }));
    await waitFor(() => expect(syncBodies(1)).toEqual([{}, { epgOnly: true }, { full: true }]));
    await waitFor(() => expect(count(calls, 'GET', '/api/portals')).toBe(3));

    fireEvent.click(within(card('Two')).getByRole('button', { name: 'Sync now' }));
    await waitFor(() => expect(alert).toHaveBeenCalledWith('Already syncing'));
    expect(syncBodies(2)).toEqual([{}]);
    await waitFor(() => expect(count(calls, 'GET', '/api/portals')).toBe(4));
    expect(alert).toHaveBeenCalledTimes(1);
  });

  test('removes a portal only after confirmation', async () => {
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    const { calls } = setup({
      portals: [makePortal({ id: 1, name: 'One' }), makePortal({ id: 2, name: 'Two' })],
      routes: { 'DELETE /api/portals/2': { ok: true } },
    });
    fireEvent.click(within(card('Two')).getByRole('button', { name: 'Remove' }));
    expect(confirm).toHaveBeenCalledWith('Remove Two? Favorites and history for it will be deleted.');
    expect(count(calls, 'DELETE', '/api/portals/2')).toBe(0);

    confirm.mockReturnValue(true);
    fireEvent.click(within(card('Two')).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(count(calls, 'DELETE', '/api/portals/2')).toBe(1));
    await waitFor(() => expect(count(calls, 'GET', '/api/portals')).toBe(1));
  });

  test('links to add and edit portals', () => {
    setup();
    expect(screen.getByRole('link', { name: '+ Add portal' })).toHaveAttribute('href', '/settings/portals/new');
    fireEvent.click(within(card('Mock')).getByRole('link', { name: 'Edit' }));
    expect(screen.getByTestId('other-route')).toBeInTheDocument();
  });

  test('manages visible groups per section', async () => {
    let live = [
      { id: 'n/1', title: 'News', hidden: 0, censored: 0, count: 10 },
      { id: 'k', title: 'Kids', hidden: 1, censored: 0, count: null },
    ];
    const { calls } = setup({
      routes: {
        'GET /api/p/1/live/categories': () => live,
        'GET /api/p/1/vod/categories': [{ id: 'v', title: 'Action films', hidden: 0, censored: 0, count: 3 }],
        'GET /api/p/1/series/categories': [{ id: 's', title: 'Dramas', hidden: 0, censored: 0, count: 4 }],
        'PUT /api/p/1/categories/live/n%2F1': () => {
          live = [{ ...live[0], hidden: 1 }, live[1]];
          return { ok: true };
        },
        'PUT /api/p/1/categories/live/k': { ok: true },
        'PUT /api/p/1/categories/vod/v': { ok: true },
      },
    });
    expect(screen.getByRole('heading', { name: 'Manage groups' })).toBeInTheDocument();
    expect(calls.some((c) => c.path.endsWith('/categories'))).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Show / hide groups' }));
    const news = (await screen.findByLabelText(/News/)) as HTMLInputElement;
    expect(news).toBeChecked();
    expect(screen.getByLabelText('Kids')).not.toBeChecked();
    expect(screen.getByText('10')).toHaveClass('group-count');
    expect(screen.getByText('Live TV')).toHaveClass('active');

    fireEvent.click(news);
    await waitFor(() => expect(screen.getByLabelText(/News/)).not.toBeChecked());
    expect(calls.find((c) => c.path === '/api/p/1/categories/live/n%2F1')!.body).toEqual({ hidden: true });
    fireEvent.click(screen.getByLabelText('Kids'));
    await waitFor(() => expect(calls.find((c) => c.path === '/api/p/1/categories/live/k')?.body).toEqual({ hidden: false }));

    fireEvent.click(screen.getByText('Movies'));
    expect(await screen.findByLabelText(/Action films/)).toBeChecked();
    expect(screen.getByText('Movies')).toHaveClass('active');
    const vodFetches = () => count(calls, 'GET', '/api/p/1/vod/categories');
    expect(vodFetches()).toBe(1);
    fireEvent.click(screen.getByLabelText(/Action films/));
    await waitFor(() => expect(calls.find((c) => c.path === '/api/p/1/categories/vod/v')?.body).toEqual({ hidden: true }));
    await waitFor(() => expect(vodFetches()).toBe(2));
    fireEvent.click(screen.getByText('Series'));
    expect(await screen.findByLabelText(/Dramas/)).toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByLabelText(/Dramas/)).not.toBeInTheDocument();
  });

  test('changes the guide range', async () => {
    let hours = 48;
    const { calls } = setup({
      routes: {
        'GET /api/status': () => ({ ffmpeg: true, settings: { epgHours: hours } }),
        'PUT /api/settings': (c: ApiCall) => {
          hours = c.body.epgHours;
          return { ok: true };
        },
      },
    });
    const select = screen.getByRole('combobox', { name: 'TV guide range' }) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(['12 hours', '24 hours', '2 days', '3 days', '7 days']);
    expect(select.value).toBe('24');
    await waitFor(() => expect(select.value).toBe('48'));
    fireEvent.change(select, { target: { value: '168' } });
    await waitFor(() => expect(select.value).toBe('168'));
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({ epgHours: 168 });
    expect(count(calls, 'GET', '/api/status')).toBe(2);
  });

  test('changes how many downloads run at once', async () => {
    let n: number | undefined;
    const { calls } = setup({
      routes: {
        'GET /api/status': () => ({ ffmpeg: true, settings: { epgHours: 24, ...(n ? { downloadConcurrency: n } : {}) } }),
        'PUT /api/settings': (c: ApiCall) => {
          n = c.body.downloadConcurrency;
          return { ok: true };
        },
      },
    });
    const select = screen.getByRole('combobox', { name: 'Downloads at once' }) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(['1 (safest)', '2', '3']);
    expect(select.value).toBe('1');
    await waitFor(() => expect(count(calls, 'GET', '/api/status')).toBe(1));
    await screen.findByText('available');
    fireEvent.change(select, { target: { value: '2' } });
    await waitFor(() => expect(select.value).toBe('2'));
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({ downloadConcurrency: 2 });
  });

  test('free up server space: delete after Save offline, and delete watched downloads', async () => {
    let settings: Record<string, unknown> = { epgHours: 24 };
    const { calls } = setup({
      routes: {
        'GET /api/status': () => ({ ffmpeg: true, settings }),
        'PUT /api/settings': (c: ApiCall) => {
          settings = { ...settings, ...c.body };
          return settings;
        },
      },
    });
    const after = screen.getByRole('combobox', { name: 'Delete from server after Save offline' }) as HTMLSelectElement;
    const watched = screen.getByRole('combobox', { name: 'Delete watched downloads' }) as HTMLSelectElement;
    expect([...watched.options].map((o) => o.textContent)).toEqual(['Never', 'After 1 day', 'After 3 days', 'After 7 days', 'After 30 days']);
    await screen.findByText('available');
    expect(after.value).toBe('off');
    expect(watched.value).toBe('0');
    expect(screen.getByText(/These free up space on the server/)).toBeInTheDocument();
    fireEvent.change(after, { target: { value: 'on' } });
    await waitFor(() => expect(after.value).toBe('on'));
    fireEvent.change(watched, { target: { value: '7' } });
    await waitFor(() => expect(watched.value).toBe('7'));
    expect(calls.filter((c) => c.method === 'PUT').map((c) => c.body)).toEqual([{ deleteAfterSaveOffline: true }, { autoDeleteWatchedDays: 7 }]);
    fireEvent.change(after, { target: { value: 'off' } });
    await waitFor(() => expect(after.value).toBe('off'));
    expect(calls.filter((c) => c.method === 'PUT').at(-1)!.body).toEqual({ deleteAfterSaveOffline: false });
  });

  test('AirPlay video to the TV: off by default, saved on this device only', async () => {
    const { calls } = setup();
    const sel = screen.getByRole('combobox', { name: 'AirPlay video to the TV' }) as HTMLSelectElement;
    expect(sel.value).toBe('off');
    expect(screen.getByText(/use Screen Mirroring from Control Center/)).toBeInTheDocument();
    fireEvent.change(sel, { target: { value: 'on' } });
    await waitFor(() => expect(sel.value).toBe('on'));
    expect(localStorage.getItem('lumen.airplay')).toBe('1');
    fireEvent.change(sel, { target: { value: 'off' } });
    await waitFor(() => expect(sel.value).toBe('off'));
    expect(localStorage.getItem('lumen.airplay')).toBe('0');
    expect(calls.some((c) => c.method === 'PUT')).toBe(false); // not a server setting
    localStorage.clear();
  });

  test('preferred audio language', async () => {
    let settings: Record<string, unknown> = {};
    const { calls } = setup({
      routes: {
        'GET /api/status': () => ({ ffmpeg: true, settings }),
        'PUT /api/settings': (c: ApiCall) => (settings = { ...settings, ...c.body }),
      },
    });
    const select = screen.getByRole('combobox', { name: 'Preferred audio language' }) as HTMLSelectElement;
    expect([...select.options].slice(0, 3).map((o) => o.textContent)).toEqual(['Provider default', 'English', 'French']);
    await screen.findByText('available');
    expect(select.value).toBe('');
    fireEvent.change(select, { target: { value: 'eng' } });
    await waitFor(() => expect(select.value).toBe('eng'));
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({ audioLanguage: 'eng' });
  });

  test('download hours: presets, any time, and a custom window set elsewhere', async () => {
    let w: unknown = { start: 3, end: 9 };
    const { calls } = setup({
      routes: {
        'GET /api/status': () => ({ ffmpeg: true, settings: { epgHours: 24, downloadWindow: w } }),
        'PUT /api/settings': (c: ApiCall) => {
          w = c.body.downloadWindow;
          return { ok: true };
        },
      },
    });
    const select = screen.getByRole('combobox', { name: 'Download hours' }) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe('custom'));
    expect([...select.options].map((o) => o.textContent)).toEqual(['Any time', '01:00–07:00', '00:00–06:00', '02:00–08:00', '23:00–07:00', '03:00–09:00']);
    fireEvent.change(select, { target: { value: '23-7' } });
    await waitFor(() => expect(select.value).toBe('23-7'));
    expect(calls.filter((c) => c.method === 'PUT').at(-1)!.body).toEqual({ downloadWindow: { start: 23, end: 7 } });
    fireEvent.change(select, { target: { value: 'any' } });
    await waitFor(() => expect(select.value).toBe('any'));
    expect(calls.filter((c) => c.method === 'PUT').at(-1)!.body).toEqual({ downloadWindow: null });
    expect(select.options).toHaveLength(5);
  });

  test('shows server status, defaults the guide range, and logs out when auth is on', async () => {
    const { calls } = setup({
      portals: [],
      routes: {
        'GET /api/status': { ffmpeg: false, settings: {} },
        'GET /api/auth': { required: true, ok: true },
        'POST /api/auth/logout': { ok: true },
      },
    });
    expect(await screen.findByText(/not found — MPEG-TS channels won't play on iPhone/)).toHaveClass('err');
    expect(screen.queryByRole('heading', { name: 'Manage groups' })).not.toBeInTheDocument();
    expect((screen.getByRole('combobox', { name: 'TV guide range' }) as HTMLSelectElement).value).toBe('24');
    fireEvent.click(await screen.findByRole('button', { name: 'Log out' }));
    await waitFor(() => expect(count(calls, 'POST', '/api/auth/logout')).toBe(1));
    // Everything is refetched after logging out.
    await waitFor(() => expect(count(calls, 'GET', '/api/auth')).toBe(2));
    expect(count(calls, 'GET', '/api/status')).toBe(2);
  });

  test('reports ffmpeg as available and hides logout without auth', async () => {
    const { calls } = setup();
    expect(await screen.findByText('available')).toHaveClass('ok');
    await waitFor(() => expect(count(calls, 'GET', '/api/auth')).toBe(1));
    expect(screen.queryByRole('button', { name: 'Log out' })).not.toBeInTheDocument();
  });
});
