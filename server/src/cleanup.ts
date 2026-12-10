// Frees server space: ready downloads that were watched to the end are deleted N days later
// (the `autoDeleteWatchedDays` setting; 0 = off). The other space setting, `deleteAfterSaveOffline`,
// is acted on by the app, which deletes the server download once its device copy is saved.
import { getSetting, sql } from './db.ts';
import { nowSec } from './http.ts';
import { removeDownload } from './downloads.ts';

/** Choices for Settings → Delete watched downloads (days; 0 = never). */
export const AUTO_DELETE_DAYS = [0, 1, 3, 7, 30];

/** Watched = position/duration at or above this (the app uses the same rule). */
export const WATCHED = 0.95;

/** Tunables (tests shrink them). */
export const cleanupTiming = { firstRunMs: 30_000, everyMs: 3600_000 };

export function autoDeleteWatchedDays(): number {
  const n = getSetting<unknown>('autoDeleteWatchedDays', 0);
  return AUTO_DELETE_DAYS.includes(n as number) ? (n as number) : 0;
}

export const deleteAfterSaveOffline = (): boolean => getSetting<unknown>('deleteAfterSaveOffline', false) === true;

/**
 * Deletes ready downloads whose watch history shows them finished more than `days` days ago.
 * History rows match downloads on (portal, kind, item id). Returns the ids deleted.
 */
export function deleteWatchedDownloads(days = autoDeleteWatchedDays(), now = nowSec()): string[] {
  if (!days) return [];
  const ids = sql
    .all<{ id: string }>(
      `SELECT d.id FROM downloads d
       JOIN history h ON h.portal_id = d.portal_id AND h.kind = d.kind AND h.item_id = d.item_id
       WHERE d.status = 'ready' AND h.duration > 0 AND h.position / h.duration >= :watched AND h.watched_at < :cutoff`,
      { watched: WATCHED, cutoff: now - days * 86_400 },
    )
    .map((r) => r.id);
  for (const id of ids) removeDownload(id);
  return ids;
}

let timers: ReturnType<typeof setTimeout>[] = [];

/** Runs shortly after start, then every cleanupTiming.everyMs. */
export function initCleanup() {
  stopCleanup();
  const first = setTimeout(() => deleteWatchedDownloads(), cleanupTiming.firstRunMs);
  const every = setInterval(() => deleteWatchedDownloads(), cleanupTiming.everyMs);
  first.unref();
  every.unref();
  timers = [first, every];
}

export function stopCleanup() {
  for (const t of timers) clearTimeout(t);
  timers = [];
}
