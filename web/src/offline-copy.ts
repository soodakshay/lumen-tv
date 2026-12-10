// Copies a server download into the browser's private file storage (OPFS), streaming it to disk.
// Runs inside offline-worker.ts: Safari only offers synchronous file handles in workers.

/** Folder inside the origin's private file system. */
export const OFFLINE_DIR = 'downloads';
export const offlineName = (id: string) => `${id}.mp4`;

export async function offlineDir(root?: FileSystemDirectoryHandle): Promise<FileSystemDirectoryHandle> {
  return (root ?? (await navigator.storage.getDirectory())).getDirectoryHandle(OFFLINE_DIR, { create: true });
}

type SyncHandle = { truncate(n: number): void; write(b: Uint8Array, o: { at: number }): number; flush(): void; close(): void };

/** Streams `url` into `name`; reports (bytes so far, total or 0) at most every 500ms and at the end. */
export async function copyToDevice(
  url: string,
  name: string,
  onProgress: (loaded: number, total: number) => void,
  root?: FileSystemDirectoryHandle,
): Promise<number> {
  const res = await fetch(url, { credentials: 'same-origin' });
  if (!res.ok || !res.body) throw new Error(`The server answered HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length')) || 0;
  const file = await (await offlineDir(root)).getFileHandle(name, { create: true });
  const reader = res.body.getReader();
  let loaded = 0;
  let last = 0;
  const report = (force: boolean) => {
    if (!force && Date.now() - last < 500) return;
    last = Date.now();
    onProgress(loaded, total);
  };

  if ('createSyncAccessHandle' in file) {
    const h: SyncHandle = await (file as any).createSyncAccessHandle();
    try {
      h.truncate(0);
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        h.write(value, { at: loaded });
        loaded += value.byteLength;
        report(false);
      }
      h.flush();
    } finally {
      h.close();
    }
  } else {
    // Browsers without sync handles (older Firefox): the async writer.
    const w = await (file as any).createWritable();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await w.write(value);
        loaded += value.byteLength;
        report(false);
      }
    } finally {
      await w.close();
    }
  }
  report(true);
  return loaded;
}
