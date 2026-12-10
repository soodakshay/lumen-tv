import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { offline, offlineDeps, useOffline } from '../../src/offline';
import type { WorkerMsg } from '../../src/offline-worker';
import { FakeDir } from '../fakeOpfs';
import { makeDownload } from '../utils';

const realDeps = { ...offlineDeps };
let root: FakeDir;

/** A worker whose replies the test scripts. */
class FakeWorker {
  onmessage: ((e: MessageEvent<WorkerMsg>) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  posted: unknown[] = [];
  terminate = vi.fn();
  postMessage(m: unknown) {
    this.posted.push(m);
  }
  send(m: WorkerMsg) {
    this.onmessage!({ data: m } as MessageEvent<WorkerMsg>);
  }
}
let workers: FakeWorker[];

beforeEach(() => {
  root = new FakeDir();
  workers = [];
  offlineDeps.root = async () => root as any;
  offlineDeps.createWorker = () => {
    const w = new FakeWorker();
    workers.push(w);
    return w as unknown as Worker;
  };
  vi.stubGlobal('navigator', { storage: { persist: vi.fn(async () => true), getDirectory: async () => root } });
  offline.reload();
});
afterEach(() => {
  Object.assign(offlineDeps, realDeps);
  localStorage.clear();
  offline.reload();
});

const tick = () => new Promise((r) => setTimeout(r, 0));
const stored = () => JSON.parse(localStorage.getItem('lumen.offline')!);

describe('saving a download', () => {
  test('progress, then the copy is listed and remembered', async () => {
    const d = makeDownload({ bytes: 100 });
    const p = offline.save(d);
    expect(offline.saving('d1')).toEqual({ loaded: 0, total: 100 });
    const w = workers[0];
    expect(w.posted).toEqual([{ url: '/api/downloads/d1/file', name: 'd1.mp4' }]);
    expect(navigator.storage.persist).toHaveBeenCalled();
    expect(await offline.save(d)).toBe(false); // already saving: ignored
    expect(workers).toHaveLength(1);

    w.send({ type: 'progress', loaded: 40, total: 0 });
    expect(offline.saving('d1')).toEqual({ loaded: 40, total: 100 });
    w.send({ type: 'progress', loaded: 50, total: 120 });
    expect(offline.saving('d1')).toEqual({ loaded: 50, total: 120 });
    w.send({ type: 'done', bytes: 120 });
    expect(await p).toBe(true);
    expect(offline.saving('d1')).toBeUndefined();
    expect(w.terminate).toHaveBeenCalled();
    expect(offline.get('d1')).toMatchObject({ id: 'd1', title: 'Movie 1', bytes: 120, savedAt: expect.any(Number) });
    expect(offline.get('d1')).not.toHaveProperty('status');
    expect(offline.find(1, 'vod', 'm1')!.id).toBe('d1');
    expect(stored()).toHaveLength(1);
  });

  test('saving a title again replaces its copy', async () => {
    const first = offline.save(makeDownload({ id: 'other', itemId: 'm2' }));
    workers[0].send({ type: 'done', bytes: 1 });
    await first;
    const again = offline.save(makeDownload());
    workers[1].send({ type: 'done', bytes: 2 });
    await again;
    const third = offline.save(makeDownload());
    workers[2].send({ type: 'done', bytes: 3 });
    await third;
    expect(offline.list().map((c) => [c.id, c.bytes])).toEqual([
      ['other', 1],
      ['d1', 3],
    ]);
  });

  test('unknown size, and browsers without persist()', async () => {
    vi.stubGlobal('navigator', { storage: {} });
    const p = offline.save(makeDownload({ bytes: null }));
    expect(offline.saving('d1')).toEqual({ loaded: 0, total: 0 });
    workers[0].send({ type: 'progress', loaded: 5, total: 0 });
    expect(offline.saving('d1')).toEqual({ loaded: 5, total: 0 });
    workers[0].send({ type: 'done', bytes: 5 });
    await p;
    expect(offline.list()).toHaveLength(1);
  });

  test('a refused persist() is ignored', async () => {
    vi.stubGlobal('navigator', { storage: { persist: () => Promise.reject(new Error('no')) } });
    const p = offline.save(makeDownload());
    workers[0].send({ type: 'done', bytes: 1 });
    await p;
    expect(offline.list()).toHaveLength(1);
  });

  test.each([
    ['the worker reports an error', (w: FakeWorker) => w.send({ type: 'error', message: 'HTTP 404' }), 'HTTP 404'],
    ['the worker crashes', (w: FakeWorker) => w.onerror!({ message: 'boom' } as ErrorEvent), 'boom'],
    ['the worker crashes silently', (w: FakeWorker) => w.onerror!({ message: '' } as ErrorEvent), 'Saving failed'],
  ])('%s: the error is kept and the partial file removed', async (_label, fail, message) => {
    const dir = await root.getDirectoryHandle('downloads', { create: true });
    await dir.getFileHandle('d1.mp4', { create: true });
    const p = offline.save(makeDownload());
    fail(workers[0]);
    expect(await p).toBe(false);
    expect(offline.error('d1')).toBe(message);
    expect(dir.removed).toEqual(['d1.mp4']);
    expect(offline.list()).toEqual([]);
    // Saving again clears the old error.
    const again = offline.save(makeDownload());
    expect(offline.error('d1')).toBeUndefined();
    workers[1].send({ type: 'done', bytes: 1 });
    await again;
  });

  test('an error without a message, and no partial file to remove', async () => {
    const p = offline.save(makeDownload());
    workers[0].onmessage = null;
    // Reject through the worker error path with an odd value.
    workers[0].onerror!({} as ErrorEvent);
    await p;
    expect(offline.error('d1')).toBe('Saving failed');
  });

  test('cancel stops saving without recording an error', async () => {
    const p = offline.save(makeDownload());
    offline.cancel('d1');
    offline.cancel('nope');
    expect(await p).toBe(false);
    expect(offline.saving('d1')).toBeUndefined();
    expect(offline.error('d1')).toBeUndefined();
    expect(workers[0].terminate).toHaveBeenCalled();
  });
});

describe('device copies', () => {
  async function saved() {
    const p = offline.save(makeDownload());
    const dir = await root.getDirectoryHandle('downloads', { create: true });
    const h = await dir.getFileHandle('d1.mp4', { create: true });
    h.data = new TextEncoder().encode('video');
    workers[0].send({ type: 'done', bytes: 5 });
    await p;
    return dir;
  }

  test('url() gives a blob URL for the file', async () => {
    await saved();
    const create = vi.fn((f: File) => `blob:${f.name}`);
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: create }));
    expect(await offline.url('d1')).toBe('blob:d1.mp4');
    await expect(offline.url('missing')).rejects.toThrow('missing.mp4 missing');
  });

  test('remove() deletes the file and the entry (even if the file is already gone)', async () => {
    const dir = await saved();
    await offline.remove('d1');
    expect(dir.removed).toEqual(['d1.mp4']);
    expect(offline.list()).toEqual([]);
    await offline.remove('d1');
    expect(stored()).toEqual([]);
  });

  test('bad stored data reads as empty', () => {
    localStorage.setItem('lumen.offline', '{broken');
    offline.reload();
    expect(offline.list()).toEqual([]);
    localStorage.setItem('lumen.offline', '{"a":1}');
    offline.reload();
    expect(offline.list()).toEqual([]);
  });
});

describe('environment', () => {
  test('supported() needs a secure context, workers and OPFS', () => {
    const secure = (v: boolean) => Object.defineProperty(window, 'isSecureContext', { configurable: true, value: v });
    vi.stubGlobal('Worker', class {});
    secure(true);
    expect(offline.supported()).toBe(true);
    vi.stubGlobal('navigator', { storage: {} });
    expect(offline.supported()).toBe(false);
    vi.stubGlobal('navigator', {});
    expect(offline.supported()).toBe(false);
    vi.stubGlobal('navigator', { storage: { getDirectory: () => {} } });
    vi.stubGlobal('Worker', undefined);
    expect(offline.supported()).toBe(false);
    secure(false);
    expect(offline.supported()).toBe(false);
  });

  test('usage() reports what the browser estimates', async () => {
    const est = (v: unknown) => vi.stubGlobal('navigator', { storage: { estimate: v } });
    est(async () => ({ usage: 10, quota: 100 }));
    expect(await offline.usage()).toEqual({ usage: 10, quota: 100 });
    est(async () => ({ quota: 100 }));
    expect(await offline.usage()).toEqual({ usage: 0, quota: 100 });
    est(async () => ({ usage: 1, quota: 0 }));
    expect(await offline.usage()).toBeNull();
    est(() => Promise.reject(new Error('no')));
    expect(await offline.usage()).toBeNull();
    est(undefined);
    expect(await offline.usage()).toBeNull();
    vi.stubGlobal('navigator', {});
    expect(await offline.usage()).toBeNull();
  });

  test('the real deps use the browser storage and a module worker', async () => {
    const made: unknown[][] = [];
    vi.stubGlobal(
      'Worker',
      class {
        constructor(...args: unknown[]) {
          made.push(args);
        }
      },
    );
    expect(await realDeps.root()).toBe(root);
    realDeps.createWorker();
    expect(String(made[0][0])).toContain('offline-worker');
    expect(made[0][1]).toEqual({ type: 'module' });
  });

  test('useOffline re-renders on changes', async () => {
    function Count() {
      const off = useOffline();
      return <div>copies: {off.list().length}</div>;
    }
    render(<Count />);
    expect(screen.getByText('copies: 0')).toBeInTheDocument();
    const p = offline.save(makeDownload());
    await act(async () => {
      workers[0].send({ type: 'done', bytes: 1 });
      await p;
      await tick();
    });
    expect(screen.getByText('copies: 1')).toBeInTheDocument();
  });
});
