import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { DownloadButton } from '../../src/components/DownloadButton';
import { fmtBytes, fmtSpeed } from '../../src/downloads';
import { offline } from '../../src/offline';
import type { Download } from '../../src/types';
import { makeDownload, makePortal, mockApi, newQueryClient, renderWithProviders, reply } from '../utils';

afterEach(() => {
  vi.restoreAllMocks();
  offline.reload();
});

const item = { kind: 'vod' as const, request: { kind: 'vod' as const, id: 'm1' }, itemId: 'm1', title: 'Movie 1', subtitle: 'Sub' };

function setup(items: Download[], { compact = false, routes = {} as Record<string, unknown> } = {}) {
  const calls = mockApi({ 'GET /api/portals': [makePortal()], 'GET /api/downloads': { items, freeBytes: null }, ...routes });
  const client = newQueryClient();
  client.setQueryData(['portals'], [makePortal()]);
  renderWithProviders(<DownloadButton pid={1} item={item} compact={compact} />, { client });
  return calls;
}

describe('labels for each state', () => {
  test.each([
    [[], 'Download', ''],
    [[makeDownload({ status: 'queued', progress: null })], 'Queued', '…'],
    [[makeDownload({ status: 'downloading', progress: null })], 'Downloading …', '…'],
    [[makeDownload({ status: 'downloading', progress: 0.3 })], 'Downloading 30%', '30%'],
    [[makeDownload({ status: 'failed', error: 'HTTP 404' })], 'Retry download', '!'],
    [[makeDownload()], 'Downloaded', '✓'],
  ])('%#: full and compact', async (items, label, short) => {
    setup(items as Download[]);
    expect(await screen.findByRole('button', { name: new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) })).toBeInTheDocument();
    document.body.innerHTML = '';
    setup(items as Download[], { compact: true });
    const btn = await screen.findByRole('button', { name: `${label}: Sub` });
    expect(btn.textContent).toBe(short);
  });

  test('compact label falls back to the title', async () => {
    mockApi({ 'GET /api/portals': [makePortal()], 'GET /api/downloads': { items: [], freeBytes: null } });
    renderWithProviders(<DownloadButton pid={1} item={{ ...item, subtitle: undefined }} compact />);
    expect(await screen.findByRole('button', { name: 'Download: Movie 1' })).toBeInTheDocument();
  });

  test('a failed download shows why and retries', async () => {
    const calls = setup([makeDownload({ status: 'failed', error: 'HTTP 404' })], { routes: { 'POST /api/downloads/d1/retry': makeDownload() } });
    expect(await screen.findByText('HTTP 404')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Retry download/ }));
    await waitFor(() => expect(calls.some((c) => c.path === '/api/downloads/d1/retry')).toBe(true));
  });

  test('add errors are shown (with a fallback message)', async () => {
    setup([], { routes: { 'POST /api/p/1/downloads': reply(500, { error: 'Disk full' }) } });
    fireEvent.click(await screen.findByRole('button', { name: /Download/ }));
    expect(await screen.findByText('Disk full')).toBeInTheDocument();
    document.body.innerHTML = '';
    setup([], { routes: { 'POST /api/p/1/downloads': () => Promise.reject(new Error('')) } });
    fireEvent.click(await screen.findByRole('button', { name: /Download/ }));
    expect(await screen.findByText('Download failed')).toBeInTheDocument();
  });
});

describe('saving to this device', () => {
  test('Save offline → Saving n% (tap to cancel) → Saved offline', async () => {
    vi.spyOn(offline, 'supported').mockReturnValue(true);
    const save = vi.spyOn(offline, 'save').mockResolvedValue(true);
    const calls = setup([makeDownload()]);
    fireEvent.click(await screen.findByRole('button', { name: /Save offline/ }));
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ id: 'd1' }));
    await waitFor(() => expect(save).toHaveReturned());
    await new Promise((r) => setTimeout(r, 0));
    // The setting is off: the server copy stays.
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  test('with "delete after Save offline" on, a finished save deletes the server copy; a failed one does not', async () => {
    vi.spyOn(offline, 'supported').mockReturnValue(true);
    const save = vi.spyOn(offline, 'save').mockResolvedValue(false);
    const calls = mockApi({
      'GET /api/portals': [makePortal()],
      'GET /api/downloads': { items: [makeDownload()], freeBytes: null, deleteAfterSaveOffline: true },
      'DELETE /api/downloads/d1': reply(500, { error: 'Disk busy' }),
    });
    const client = newQueryClient();
    client.setQueryData(['portals'], [makePortal()]);
    renderWithProviders(<DownloadButton pid={1} item={item} />, { client });
    fireEvent.click(await screen.findByRole('button', { name: /Save offline/ }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);

    save.mockResolvedValue(true);
    fireEvent.click(screen.getByRole('button', { name: /Save offline/ }));
    expect(await screen.findByText('Disk busy')).toBeInTheDocument();
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual(['/api/downloads/d1']);
  });

  test('a delete error without a message gets a fallback', async () => {
    vi.spyOn(offline, 'supported').mockReturnValue(true);
    vi.spyOn(offline, 'save').mockResolvedValue(true);
    mockApi({
      'GET /api/portals': [makePortal()],
      'GET /api/downloads': { items: [makeDownload()], freeBytes: null, deleteAfterSaveOffline: true },
      'DELETE /api/downloads/d1': () => Promise.reject(new Error('')),
    });
    const client = newQueryClient();
    client.setQueryData(['portals'], [makePortal()]);
    renderWithProviders(<DownloadButton pid={1} item={item} />, { client });
    fireEvent.click(await screen.findByRole('button', { name: /Save offline/ }));
    expect(await screen.findByText('Could not delete the server copy')).toBeInTheDocument();
  });

  test('while saving, with and without a known size', async () => {
    const saving = vi.spyOn(offline, 'saving').mockReturnValue({ loaded: 25, total: 100 });
    const cancel = vi.spyOn(offline, 'cancel').mockImplementation(() => {});
    setup([makeDownload()]);
    const btn = await screen.findByRole('button', { name: /Saving 25%/ });
    expect(btn).toHaveAttribute('title', 'Saving to this device. Tap to cancel.');
    fireEvent.click(btn);
    expect(cancel).toHaveBeenCalledWith('d1');
    document.body.innerHTML = '';
    saving.mockReturnValue({ loaded: 25, total: 0 });
    setup([makeDownload()], { compact: true });
    expect((await screen.findByRole('button', { name: 'Saving …: Sub' })).textContent).toBe('…');
  });

  test('a failed save shows its error', async () => {
    vi.spyOn(offline, 'error').mockReturnValue('Quota exceeded');
    setup([makeDownload()]);
    expect(await screen.findByText('Quota exceeded')).toBeInTheDocument();
  });

  test('a copy on this device', async () => {
    vi.spyOn(offline, 'find').mockReturnValue({ ...makeDownload(), bytes: 1, savedAt: 1 });
    setup([]);
    expect(await screen.findByRole('button', { name: /Saved offline/ })).toBeDisabled();
  });
});

test('fmtSpeed', () => {
  expect(fmtSpeed(0)).toBe('0 KB/s');
  expect(fmtSpeed(700 * 1024)).toBe('700 KB/s');
  expect(fmtSpeed(2.25 * 1024 ** 2)).toBe('2.3 MB/s');
});

test('fmtBytes', () => {
  expect(fmtBytes(512)).toBe('512 B');
  expect(fmtBytes(1536)).toBe('1.5 KB');
  expect(fmtBytes(50 * 1024 ** 2)).toBe('50 MB');
  expect(fmtBytes(3e9)).toBe('2.8 GB');
  expect(fmtBytes(5 * 1024 ** 5)).toBe('5120 TB');
});
