// In-memory stand-in for the origin private file system (navigator.storage.getDirectory()).

export class FakeSyncFile {
  data = new Uint8Array(0);
  closed = false;
  constructor(private owner: FakeFileHandle) {}
  truncate(n: number) {
    this.data = this.data.slice(0, n);
  }
  write(b: Uint8Array, { at }: { at: number }) {
    if (this.owner.failWrites) throw new Error('disk full');
    const next = new Uint8Array(Math.max(this.data.length, at + b.length));
    next.set(this.data);
    next.set(b, at);
    this.data = next;
    return b.length;
  }
  flush() {
    this.owner.data = this.data;
  }
  close() {
    this.closed = true;
  }
}

export class FakeFileHandle {
  data = new Uint8Array(0);
  failWrites = false;
  sync: FakeSyncFile | null = null;
  constructor(public name: string) {}
  async getFile() {
    return new File([this.data], this.name, { type: 'video/mp4' });
  }
}

/** A handle with sync access (Safari/Chrome in a worker). */
export class FakeSyncHandle extends FakeFileHandle {
  async createSyncAccessHandle() {
    this.sync = new FakeSyncFile(this);
    return this.sync;
  }
}

/** A handle with only the async writer. */
export class FakeWritableHandle extends FakeFileHandle {
  closed = false;
  async createWritable() {
    const chunks: Uint8Array[] = [];
    return {
      write: async (b: Uint8Array) => {
        if (this.failWrites) throw new Error('disk full');
        chunks.push(b);
      },
      close: async () => {
        this.closed = true;
        const total = chunks.reduce((n, c) => n + c.length, 0);
        this.data = new Uint8Array(total);
        let at = 0;
        for (const c of chunks) {
          this.data.set(c, at);
          at += c.length;
        }
      },
    };
  }
}

export class FakeDir {
  dirs = new Map<string, FakeDir>();
  files = new Map<string, FakeFileHandle>();
  removed: string[] = [];
  constructor(private kind: 'sync' | 'writable' = 'sync') {}
  async getDirectoryHandle(name: string, { create = false } = {}) {
    if (!this.dirs.has(name)) {
      if (!create) throw new DOMException('missing', 'NotFoundError');
      this.dirs.set(name, new FakeDir(this.kind));
    }
    return this.dirs.get(name)!;
  }
  async getFileHandle(name: string, { create = false } = {}) {
    if (!this.files.has(name)) {
      if (!create) throw new DOMException(`${name} missing`, 'NotFoundError');
      this.files.set(name, this.kind === 'sync' ? new FakeSyncHandle(name) : new FakeWritableHandle(name));
    }
    return this.files.get(name)!;
  }
  async removeEntry(name: string) {
    if (!this.files.delete(name)) throw new DOMException(`${name} missing`, 'NotFoundError');
    this.removed.push(name);
  }
}

/** A streamed response with these chunks (and Content-Length unless `length` is false). */
export function chunked(chunks: string[], { status = 200, length = true } = {}) {
  const enc = new TextEncoder();
  const parts = chunks.map((c) => enc.encode(c));
  const total = parts.reduce((n, p) => n + p.length, 0);
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      for (const p of parts) ctrl.enqueue(p);
      ctrl.close();
    },
  });
  return new Response(body, { status, headers: length ? { 'content-length': String(total) } : {} });
}

export const text = (b: Uint8Array) => new TextDecoder().decode(b);
