// Copies of downloads kept on this device, playable with no network.
// Files live in the origin's private file system (OPFS); their details in localStorage, so the
// Downloads page can list them even when the server is unreachable.
import { useSyncExternalStore } from 'react';
import { OFFLINE_DIR, offlineName } from './offline-copy';
import type { WorkerMsg } from './offline-worker';
import type { Download } from './types';

export type DeviceCopy = Omit<Download, 'status' | 'progress' | 'error'> & { bytes: number; savedAt: number };
export interface Saving {
  loaded: number;
  total: number;
}

const KEY = 'lumen.offline';

/** Replaceable in tests. */
export const offlineDeps = {
  root: () => navigator.storage.getDirectory(),
  createWorker: (): Worker => new Worker(new URL('./offline-worker.ts', import.meta.url), { type: 'module' }),
};

function read(): DeviceCopy[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

let copies = read();
const saving = new Map<string, Saving>();
const errors = new Map<string, string>();
const cancels = new Map<string, () => void>();
let version = 0;
const listeners = new Set<() => void>();

function emit() {
  version++;
  for (const l of listeners) l();
}

function store(next: DeviceCopy[]) {
  copies = next;
  localStorage.setItem(KEY, JSON.stringify(copies));
  emit();
}

async function dir() {
  return (await offlineDeps.root()).getDirectoryHandle(OFFLINE_DIR, { create: true });
}

export const offline = {
  /** OPFS + workers + a secure context (https or localhost). */
  supported(): boolean {
    return Boolean(window.isSecureContext && typeof Worker !== 'undefined' && navigator.storage?.getDirectory);
  },
  subscribe(l: () => void) {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  version: () => version,
  /** Re-reads localStorage (tests, or another tab). */
  reload() {
    copies = read();
    emit();
  },

  list: (): DeviceCopy[] => copies,
  get: (id: string) => copies.find((c) => c.id === id),
  find: (pid: number, kind: Download['kind'], itemId: string) => copies.find((c) => c.portalId === pid && c.kind === kind && c.itemId === itemId),
  saving: (id: string) => saving.get(id),
  error: (id: string) => errors.get(id),

  /** Copies a ready server download onto this device. True once the copy is saved (false if it failed, was cancelled, or was already saving). */
  async save(d: Download): Promise<boolean> {
    if (saving.has(d.id)) return false;
    errors.delete(d.id);
    saving.set(d.id, { loaded: 0, total: d.bytes ?? 0 });
    emit();
    // Ask the browser not to evict our files under storage pressure (granted for Home Screen apps).
    navigator.storage?.persist?.().catch(() => {});
    const worker = offlineDeps.createWorker();
    try {
      const bytes = await new Promise<number>((resolve, reject) => {
        cancels.set(d.id, () => reject(new DOMException('Cancelled', 'AbortError')));
        worker.onmessage = (e: MessageEvent<WorkerMsg>) => {
          const m = e.data;
          if (m.type === 'progress') {
            saving.set(d.id, { loaded: m.loaded, total: m.total || (d.bytes ?? 0) });
            emit();
          } else if (m.type === 'done') resolve(m.bytes);
          else reject(new Error(m.message));
        };
        worker.onerror = (e) => reject(new Error(e.message || 'Saving failed'));
        worker.postMessage({ url: `/api/downloads/${encodeURIComponent(d.id)}/file`, name: offlineName(d.id) });
      });
      const { status: _s, progress: _p, error: _e, ...rest } = d;
      saving.delete(d.id);
      store([...copies.filter((c) => c.id !== d.id), { ...rest, bytes, savedAt: Date.now() }]);
      return true;
    } catch (err: any) {
      // Always an Error/DOMException from the promise above; AbortError means the user cancelled.
      saving.delete(d.id);
      if (err.name !== 'AbortError') errors.set(d.id, err.message);
      await (await dir()).removeEntry(offlineName(d.id)).catch(() => {});
      emit();
      return false;
    } finally {
      cancels.delete(d.id);
      worker.terminate();
    }
  },

  /** Stops a save in progress (the partial file is removed). */
  cancel(id: string) {
    cancels.get(id)?.();
  },

  /** A blob: URL for the saved file. Revoke it when done. */
  async url(id: string): Promise<string> {
    const file = await (await (await dir()).getFileHandle(offlineName(id))).getFile();
    return URL.createObjectURL(file);
  },

  async remove(id: string) {
    await (await dir()).removeEntry(offlineName(id)).catch(() => {});
    errors.delete(id);
    store(copies.filter((c) => c.id !== id));
  },

  /** Bytes used / available to this app on the device, when the browser says. */
  async usage(): Promise<{ usage: number; quota: number } | null> {
    const e = await navigator.storage?.estimate?.().catch(() => null);
    return e?.quota ? { usage: e.usage ?? 0, quota: e.quota } : null;
  },
};

/** Re-renders when device copies or save progress change. */
export function useOffline() {
  useSyncExternalStore(offline.subscribe, offline.version);
  return offline;
}
