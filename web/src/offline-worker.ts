// Dedicated worker: { url, name } in → progress / done / error messages out. See offline.ts.
import { copyToDevice } from './offline-copy';

export type WorkerMsg =
  | { type: 'progress'; loaded: number; total: number }
  | { type: 'done'; bytes: number }
  | { type: 'error'; message: string };

const ctx = self as unknown as { onmessage: ((e: MessageEvent<{ url: string; name: string }>) => void) | null; postMessage(m: WorkerMsg): void };

ctx.onmessage = async (e) => {
  try {
    const bytes = await copyToDevice(e.data.url, e.data.name, (loaded, total) => ctx.postMessage({ type: 'progress', loaded, total }));
    ctx.postMessage({ type: 'done', bytes });
  } catch (err: any) {
    ctx.postMessage({ type: 'error', message: err?.message || 'Saving failed' });
  }
};
