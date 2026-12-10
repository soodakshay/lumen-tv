import { afterEach, describe, expect, test, vi } from 'vitest';
import { copyToDevice, offlineDir, offlineName } from '../../src/offline-copy';
import { chunked, FakeDir, FakeSyncHandle, FakeWritableHandle, text } from '../fakeOpfs';

afterEach(() => vi.restoreAllMocks());

const stubFetch = (res: Response) => {
  const f = vi.fn(async () => res);
  vi.stubGlobal('fetch', f);
  return f;
};

describe('copyToDevice', () => {
  test('streams into a sync access handle, reporting progress', async () => {
    const root = new FakeDir('sync');
    const f = stubFetch(chunked(['MP4', 'DATA', '!']));
    let now = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 300));
    const progress = vi.fn();
    const bytes = await copyToDevice('/api/downloads/d1/file', offlineName('d1'), progress, root as any);
    expect(bytes).toBe(8);
    expect(f).toHaveBeenCalledWith('/api/downloads/d1/file', { credentials: 'same-origin' });
    const handle = (await (await root.getDirectoryHandle('downloads')).getFileHandle('d1.mp4')) as FakeSyncHandle;
    expect(text(handle.data)).toBe('MP4DATA!');
    expect(handle.sync!.closed).toBe(true);
    // Throttled to every 500ms (the clock moves 300ms per call), plus the final report.
    expect(progress.mock.calls.at(-1)).toEqual([8, 8]);
    expect(progress.mock.calls.length).toBeLessThan(4);
  });

  test('falls back to the async writer; unknown length reports total 0', async () => {
    const root = new FakeDir('writable');
    stubFetch(chunked(['ab', 'cd'], { length: false }));
    const progress = vi.fn();
    expect(await copyToDevice('/x', 'f.mp4', progress, root as any)).toBe(4);
    const handle = (await (await root.getDirectoryHandle('downloads')).getFileHandle('f.mp4')) as FakeWritableHandle;
    expect(text(handle.data)).toBe('abcd');
    expect(progress).toHaveBeenLastCalledWith(4, 0);
  });

  test.each(['sync', 'writable'] as const)('a write error still closes the file (%s)', async (kind) => {
    const root = new FakeDir(kind);
    const handle = await (await root.getDirectoryHandle('downloads', { create: true })).getFileHandle('f.mp4', { create: true });
    handle.failWrites = true;
    stubFetch(chunked(['ab']));
    await expect(copyToDevice('/x', 'f.mp4', () => {}, root as any)).rejects.toThrow('disk full');
    if (kind === 'sync') expect(handle.sync!.closed).toBe(true);
    else expect((handle as FakeWritableHandle).closed).toBe(true);
  });

  test('server errors and empty bodies are rejected', async () => {
    stubFetch(new Response('nope', { status: 404 }));
    await expect(copyToDevice('/x', 'f.mp4', () => {}, new FakeDir() as any)).rejects.toThrow('The server answered HTTP 404');
    stubFetch(new Response(null, { status: 200 }));
    await expect(copyToDevice('/x', 'f.mp4', () => {}, new FakeDir() as any)).rejects.toThrow('The server answered HTTP 200');
  });

  test('without a root, uses the browser storage', async () => {
    const root = new FakeDir();
    vi.stubGlobal('navigator', { storage: { getDirectory: async () => root } });
    expect(await offlineDir()).toBe(root.dirs.get('downloads'));
  });
});

describe('worker', () => {
  test('posts progress and done, or the error', async () => {
    const root = new FakeDir();
    vi.stubGlobal('navigator', { storage: { getDirectory: async () => root } });
    const posted: unknown[] = [];
    vi.spyOn(window, 'postMessage').mockImplementation(((m: unknown) => posted.push(m)) as any);
    await import('../../src/offline-worker');
    const handler = (self as any).onmessage as (e: { data: unknown }) => Promise<void>;

    stubFetch(chunked(['xyz']));
    await handler({ data: { url: '/api/downloads/d1/file', name: 'd1.mp4' } });
    expect(posted).toEqual([
      { type: 'progress', loaded: 3, total: 3 },
      { type: 'progress', loaded: 3, total: 3 },
      { type: 'done', bytes: 3 },
    ]);

    posted.length = 0;
    stubFetch(new Response('x', { status: 500 }));
    await handler({ data: { url: '/x', name: 'x.mp4' } });
    expect(posted).toEqual([{ type: 'error', message: 'The server answered HTTP 500' }]);

    posted.length = 0;
    vi.stubGlobal('fetch', () => Promise.reject(undefined));
    await handler({ data: { url: '/x', name: 'x.mp4' } });
    expect(posted).toEqual([{ type: 'error', message: 'Saving failed' }]);
    (self as any).onmessage = null;
  });
});
