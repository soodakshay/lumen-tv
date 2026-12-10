// Private helpers for the sync / stream / app / routes test files.
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { sql } from '../../src/db.ts';
import { getSyncState } from '../../src/sync.ts';
import { MOCK_MAC, type MockPortal } from './mockPortal.ts';

/** Inserts a portal row pointing at the mock portal (no background sync). */
export function addPortal(portal: MockPortal, extra: Record<string, unknown> = {}): number {
  const row = { name: 'Mock', url: portal.url, mac: MOCK_MAC, ...extra };
  const cols = Object.keys(row);
  const res = sql.run(`INSERT INTO portals (${cols.join(', ')}) VALUES (${cols.map((c) => `:${c}`).join(', ')})`, row);
  return Number(res.lastInsertRowid);
}

export async function waitFor(cond: () => boolean, timeoutMs = 5000, what = 'condition') {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const waitSyncIdle = (id: number) => waitFor(() => !getSyncState(id).running, 10_000, `sync of portal ${id}`);

/** Small HTTP server for upstream edge cases the mock portal doesn't cover. */
export async function startUpstream(handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

/** A port nothing listens on (bound then released). */
export async function closedPortUrl(): Promise<string> {
  const up = await startUpstream(() => {});
  await up.close();
  return up.base;
}

export function tmpDir(prefix = 'lumen-feat-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
