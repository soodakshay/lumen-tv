/**
 * Pulls portal data into SQLite.
 *  - Live groups, channels and EPG: synced fully (auto every 12h, EPG every 4h).
 *  - Movie/series categories: synced fully; their items are synced per category on first open
 *    (portals page 10-20 items per request, so whole libraries can take thousands of requests).
 *    A "full library" sync can be requested from Settings.
 */
import { getClient } from './clients.ts';
import { getSetting, sql, tx } from './db.ts';
import { HttpError, nowSec, sleep } from './http.ts';
import { searchKey } from './searchText.ts';
import type { StalkerClient } from './stalker.ts';

export type VodKind = 'vod' | 'series';

export interface SyncState {
  running: boolean;
  stage: string;
  progress: number | null;
  error: string | null;
  startedAt: number | null;
  finishedAt: number | null;
}

const states = new Map<number, SyncState>();

export function getSyncState(portalId: number): SyncState {
  return (
    states.get(portalId) ?? { running: false, stage: 'idle', progress: null, error: null, startedAt: null, finishedAt: null }
  );
}

function absUrl(u: unknown, base: string): string | null {
  if (typeof u !== 'string' || !u.trim()) return null;
  const s = u.trim();
  try {
    if (/^https?:\/\//i.test(s)) return s;
    if (s.startsWith('/')) return new URL(s, base).href;
    if (/^[\w.-]+\.(png|jpe?g|gif|webp|svg)$/i.test(s)) return new URL(`misc/logos/320/${s}`, base).href;
    return new URL(s, base).href;
  } catch {
    return null;
  }
}

const str = (v: unknown) => (v === undefined || v === null || v === '' ? null : String(v));

export function startSync(portalId: number, opts: { full?: boolean } = {}): SyncState {
  const current = getSyncState(portalId);
  if (current.running) return current;
  const state: SyncState = { running: true, stage: 'Connecting', progress: null, error: null, startedAt: nowSec(), finishedAt: null };
  states.set(portalId, state);
  runSync(portalId, state, opts)
    .catch((err) => {
      state.error = err?.message ?? String(err);
    })
    .finally(() => {
      state.running = false;
      state.stage = state.error ? 'failed' : 'done';
      state.progress = null;
      state.finishedAt = nowSec();
    });
  return state;
}

async function runSync(portalId: number, state: SyncState, opts: { full?: boolean }) {
  const c = getClient(portalId);
  await c.authenticate();

  const info = await c.accountInfo();
  const expiry = str(info?.phone ?? info?.end_date ?? info?.expire_billing_date ?? info?.tariff_expired_date);
  if (expiry) sql.run('UPDATE portals SET expiry = ? WHERE id = ?', [expiry, portalId]);

  state.stage = 'Live TV groups';
  const genres = (await c.liveGenres()).filter((g) => g && g.id !== '*' && g.id !== undefined);
  state.stage = 'Live TV channels';
  const channels = await c.allChannels();
  saveLive(portalId, c, genres, channels);

  state.stage = 'TV guide';
  await syncEpg(portalId).catch((err) => console.warn(`[sync ${portalId}] EPG failed: ${err.message}`));

  for (const kind of ['vod', 'series'] as const) {
    state.stage = kind === 'vod' ? 'Movie categories' : 'Series categories';
    try {
      const cats = (await c.vodCategories(kind)).filter((x) => x && x.id !== undefined);
      saveCategories(portalId, kind, cats);
    } catch (err: any) {
      console.warn(`[sync ${portalId}] ${kind} categories failed: ${err.message}`);
    }
  }

  sql.run('UPDATE portals SET last_sync_at = ? WHERE id = ?', [nowSec(), portalId]);

  if (opts.full) {
    for (const kind of ['vod', 'series'] as const) {
      const cats = sql.all<{ id: string; title: string }>(
        "SELECT id, title FROM categories WHERE portal_id = ? AND kind = ? AND id != '*' AND hidden = 0 ORDER BY sort",
        [portalId, kind],
      );
      for (let i = 0; i < cats.length; i++) {
        state.stage = `${kind === 'vod' ? 'Movies' : 'Series'}: ${cats[i].title}`;
        state.progress = Math.round((i / cats.length) * 100);
        const job = ensureCategory(portalId, kind, cats[i].id, true);
        await job?.promise;
      }
    }
  }
}

function saveCategories(portalId: number, kind: string, cats: any[]) {
  tx(() => {
    cats.forEach((cat, i) => {
      sql.run(
        `INSERT INTO categories (portal_id, kind, id, title, sort, censored) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(portal_id, kind, id) DO UPDATE SET title = excluded.title, sort = excluded.sort, censored = excluded.censored`,
        [portalId, kind, String(cat.id), String(cat.title ?? cat.name ?? cat.id), i, Number(cat.censored) === 1],
      );
    });
    sql.run(
      'DELETE FROM categories WHERE portal_id = ? AND kind = ? AND id NOT IN (SELECT value FROM json_each(?))',
      [portalId, kind, JSON.stringify(cats.map((x) => String(x.id)))],
    );
  });
}

function saveLive(portalId: number, c: StalkerClient, genres: any[], channels: any[]) {
  saveCategories(portalId, 'live', genres);
  const base = c.assetBase;
  tx(() => {
    sql.run('DELETE FROM channels WHERE portal_id = ?', [portalId]);
    for (const ch of channels) {
      if (ch?.id === undefined) continue;
      const name = String(ch.name ?? `Channel ${ch.id}`);
      sql.run(
        `INSERT OR REPLACE INTO channels (portal_id, id, number, name, logo, cmd, genre_id, xmltv_id, archive, archive_hours, censored, search)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          portalId,
          String(ch.id),
          Number(ch.number) || null,
          name,
          absUrl(ch.logo, base),
          str(ch.cmd ?? ch.cmds?.[0]?.url),
          str(ch.tv_genre_id),
          str(ch.xmltv_id),
          Number(ch.tv_archive) === 1 || Number(ch.enable_tv_archive) === 1,
          Number(ch.tv_archive_duration) || null,
          Number(ch.censored) === 1,
          searchKey(name),
        ],
      );
    }
  });
}

export function saveEpg(portalId: number, data: Record<string, any[]>) {
  tx(() => {
    for (const [channelId, programs] of Object.entries(data)) {
      if (!Array.isArray(programs)) continue;
      for (const p of programs) {
        const start = Number(p.start_timestamp);
        const stop = Number(p.stop_timestamp) || start + Number(p.duration || 0);
        if (!start || !stop || stop <= start) continue;
        sql.run(
          `INSERT INTO epg (portal_id, channel_id, start, stop, title, descr, program_id) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(portal_id, channel_id, start) DO UPDATE SET stop = excluded.stop, title = excluded.title,
             descr = excluded.descr, program_id = excluded.program_id`,
          [portalId, String(p.ch_id ?? channelId), start, stop, str(p.name), str(p.descr), str(p.id)],
        );
      }
    }
  });
}

export async function syncEpg(portalId: number) {
  const hours = getSetting('epgHours', 24);
  const data = await getClient(portalId).epgInfo(hours);
  saveEpg(portalId, data);
  // Keep a week of past programs for catch-up browsing.
  sql.run('DELETE FROM epg WHERE portal_id = ? AND stop < ?', [portalId, nowSec() - 7 * 86400]);
  sql.run('UPDATE portals SET last_epg_at = ? WHERE id = ?', [nowSec(), portalId]);
}

// ---- Movies / series, synced per category on demand ----

interface CategoryJob {
  done: boolean;
  error: string | null;
  promise: Promise<void>;
}

const categoryJobs = new Map<string, CategoryJob>();

export function vodRow(portalId: number, kind: string, categoryId: string, it: any, sort: number, gen: number, base: string) {
  const series = Array.isArray(it.series) && it.series.length ? it.series.map(Number) : undefined;
  const name = String(it.name ?? it.o_name ?? `#${it.id}`);
  sql.run(
    `INSERT INTO vod_items (portal_id, kind, category_id, id, sort, gen, name, o_name, description, year, rating, poster, cmd,
       duration, genres, director, actors, added, extra, search)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(portal_id, kind, category_id, id) DO UPDATE SET sort = excluded.sort, gen = excluded.gen, name = excluded.name,
       o_name = excluded.o_name, description = excluded.description, year = excluded.year, rating = excluded.rating,
       poster = excluded.poster, cmd = excluded.cmd, duration = excluded.duration, genres = excluded.genres,
       director = excluded.director, actors = excluded.actors, added = excluded.added, extra = excluded.extra, search = excluded.search`,
    [
      portalId,
      kind,
      categoryId,
      String(it.id),
      sort,
      gen,
      name,
      str(it.o_name),
      str(it.description),
      str(it.year),
      str(it.rating_imdb && it.rating_imdb !== 'N/A' ? it.rating_imdb : it.rating_kinopoisk),
      absUrl(it.screenshot_uri ?? it.cover_big ?? it.pic, base),
      str(it.cmd),
      str(it.time ?? it.duration),
      str(it.genres_str),
      str(it.director),
      str(it.actors),
      str(it.added),
      JSON.stringify({ series, isSeries: Number(it.is_series) === 1 || undefined }),
      searchKey(name),
    ],
  );
}

/** Starts (or returns) a background sync of one movie/series category. Returns null if fresh. */
export function ensureCategory(portalId: number, kind: VodKind, categoryId: string, force = false): CategoryJob | null {
  const key = `${portalId}|${kind}|${categoryId}`;
  const running = categoryJobs.get(key);
  if (running && !running.done) return running;

  const cat = sql.get<{ synced_at: number | null }>(
    'SELECT synced_at FROM categories WHERE portal_id = ? AND kind = ? AND id = ?',
    [portalId, kind, categoryId],
  );
  if (!cat) throw new HttpError(404, 'Category not found');
  if (!force && cat.synced_at && nowSec() - cat.synced_at < 12 * 3600) return null;

  const gen = Date.now();
  const job: CategoryJob = { done: false, error: null, promise: Promise.resolve() };
  job.promise = (async () => {
    const c = getClient(portalId);
    await c.vodList(kind, categoryId, (items, page, per, total) => {
      const base = c.assetBase;
      tx(() => items.forEach((it, i) => it?.id !== undefined && vodRow(portalId, kind, categoryId, it, (page - 1) * per + i, gen, base)));
      if (page === 1) {
        sql.run('UPDATE categories SET item_count = ? WHERE portal_id = ? AND kind = ? AND id = ?', [total, portalId, kind, categoryId]);
      }
    });
    tx(() => {
      sql.run('DELETE FROM vod_items WHERE portal_id = ? AND kind = ? AND category_id = ? AND gen != ?', [portalId, kind, categoryId, gen]);
      sql.run(
        `UPDATE categories SET synced_at = ?, item_count = (SELECT COUNT(*) FROM vod_items WHERE portal_id = ? AND kind = ? AND category_id = ?)
         WHERE portal_id = ? AND kind = ? AND id = ?`,
        [nowSec(), portalId, kind, categoryId, portalId, kind, categoryId],
      );
    });
  })()
    .catch((err) => {
      job.error = err?.message ?? String(err);
    })
    .finally(() => {
      job.done = true;
    });
  categoryJobs.set(key, job);
  return job;
}

/** Waits until at least `needed` rows of a category are in the DB (or its sync finishes). */
export async function waitForCategory(portalId: number, kind: VodKind, categoryId: string, needed: number) {
  const job = ensureCategory(portalId, kind, categoryId);
  if (!job) return { complete: true };
  const t0 = Date.now();
  const count = () =>
    sql.get<{ n: number }>('SELECT COUNT(*) AS n FROM vod_items WHERE portal_id = ? AND kind = ? AND category_id = ?', [
      portalId,
      kind,
      categoryId,
    ])!.n;
  while (!job.done && Date.now() - t0 < 25_000 && count() < needed) await sleep(250);
  if (job.done && job.error && count() === 0) throw new HttpError(502, job.error);
  return { complete: job.done };
}

// ---- Scheduler ----

/** Auto-sync: full sync every 12h, EPG refresh every 4h. */
export function schedulerTick() {
  const now = nowSec();
  for (const p of sql.all<{ id: number; last_sync_at: number | null; last_epg_at: number | null }>(
    'SELECT id, last_sync_at, last_epg_at FROM portals',
  )) {
    if (getSyncState(p.id).running) continue;
    if (!p.last_sync_at || now - p.last_sync_at > 12 * 3600) startSync(p.id);
    else if (!p.last_epg_at || now - p.last_epg_at > 4 * 3600) {
      syncEpg(p.id).catch((err) => console.warn(`[epg ${p.id}] ${err.message}`));
    }
  }
}

export function startScheduler() {
  setTimeout(schedulerTick, 5_000).unref();
  setInterval(schedulerTick, 15 * 60_000).unref();
}
