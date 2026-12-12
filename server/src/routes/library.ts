import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { getClient } from '../clients.ts';
import { sql, tx } from '../db.ts';
import { HttpError, intParam, nowSec } from '../http.ts';
import { loadSeasons } from '../seasons.ts';
import { STB_UA } from '../stalker.ts';
import { searchHits, searchPage, type Scope } from '../search.ts';
import { parseQuery } from '../searchText.ts';
import { saveEpg, vodRow, waitForCategory, type VodKind } from '../sync.ts';

const pidOf = (req: FastifyRequest) => intParam((req.params as any).pid, 'portal');

function kindOf(req: FastifyRequest): VodKind {
  const k = (req.params as any).kind;
  if (k !== 'vod' && k !== 'series') throw new HttpError(404, 'Not found');
  return k;
}

const CHANNEL_COLS = `c.id, c.number, c.name, c.logo, c.genre_id, c.archive, c.archive_hours,
  e.title AS now_title, e.start AS now_start, e.stop AS now_stop`;
const NOW_JOIN = `LEFT JOIN epg e ON e.rowid = (SELECT rowid FROM epg WHERE portal_id = c.portal_id AND channel_id = c.id
  AND start <= :now AND stop > :now ORDER BY start DESC LIMIT 1)`;
const VOD_COLS = 'id, category_id, name, o_name, year, rating, poster, duration, genres, extra';

export { SEASONS_CACHE_MAX, seasonsCache } from '../seasons.ts';

export async function libraryRoutes(app: FastifyInstance) {
  // ---------- Live TV ----------

  app.get('/api/p/:pid/live/categories', async (req) => {
    const pid = pidOf(req);
    return sql.all(
      `SELECT k.id, k.title, k.hidden, k.censored,
         (SELECT COUNT(*) FROM channels c WHERE c.portal_id = k.portal_id AND c.genre_id = k.id) AS count
       FROM categories k WHERE k.portal_id = ? AND k.kind = 'live' ORDER BY k.sort`,
      [pid],
    );
  });

  app.get('/api/p/:pid/live/channels', async (req) => {
    const pid = pidOf(req);
    const { category = 'all' } = req.query as { category?: string };
    const params: Record<string, unknown> = { pid, now: nowSec() };
    let join = '';
    let where = 'c.portal_id = :pid';
    let order = 'c.number IS NULL, c.number, c.name COLLATE NOCASE';
    if (category === 'fav') {
      join = "JOIN favorites f ON f.portal_id = c.portal_id AND f.kind = 'live' AND f.item_id = c.id";
      order = 'f.sort, f.created_at';
    } else if (category === 'recent') {
      join = "JOIN history h ON h.portal_id = c.portal_id AND h.kind = 'live' AND h.item_id = c.id";
      order = 'h.watched_at DESC';
    } else if (category === 'all') {
      where += ` AND IFNULL(c.genre_id, '') NOT IN (SELECT id FROM categories WHERE portal_id = :pid AND kind = 'live' AND hidden = 1)`;
    } else {
      where += ' AND c.genre_id = :cat';
      params.cat = category;
    }
    return sql.all(`SELECT ${CHANNEL_COLS} FROM channels c ${join} ${NOW_JOIN} WHERE ${where} ORDER BY ${order}`, params);
  });

  /** Upcoming programs for one channel; falls back to the portal's short EPG when we have nothing. */
  app.get('/api/p/:pid/live/channels/:cid/epg', async (req) => {
    const pid = pidOf(req);
    const cid = String((req.params as any).cid);
    const q = () =>
      sql.all('SELECT start, stop, title, descr, program_id FROM epg WHERE portal_id = ? AND channel_id = ? AND stop > ? ORDER BY start LIMIT 12', [
        pid,
        cid,
        nowSec(),
      ]);
    let rows = q();
    if (rows.length < 2) {
      try {
        saveEpg(pid, { [cid]: await getClient(pid).shortEpg(cid, 10) });
        rows = q();
      } catch {
        /* EPG is best-effort */
      }
    }
    return rows;
  });

  /** Guide grid data for a block of channels: { [channelId]: Program[] } */
  app.get('/api/p/:pid/epg', async (req) => {
    const pid = pidOf(req);
    const { from, to, channels } = req.query as { from?: string; to?: string; channels?: string };
    const ids = String(channels ?? '').split(',').filter(Boolean).slice(0, 200);
    if (!ids.length) return {};
    const rows = sql.all<{ channel_id: string }>(
      `SELECT channel_id, start, stop, title, descr, program_id FROM epg
       WHERE portal_id = ? AND channel_id IN (${ids.map(() => '?').join(',')}) AND stop > ? AND start < ? ORDER BY start`,
      [pid, ...ids, Number(from) || 0, Number(to) || nowSec() + 86400],
    );
    const out: Record<string, unknown[]> = {};
    for (const r of rows) (out[r.channel_id] ??= []).push(r);
    return out;
  });

  // ---------- Movies & series ----------

  app.get('/api/p/:pid/:kind/categories', async (req) => {
    const pid = pidOf(req);
    return sql.all(
      'SELECT id, title, hidden, censored, item_count AS count, synced_at FROM categories WHERE portal_id = ? AND kind = ? ORDER BY sort',
      [pid, kindOf(req)],
    );
  });

  app.get('/api/p/:pid/:kind/items', async (req) => {
    const pid = pidOf(req);
    const kind = kindOf(req);
    const q = req.query as { category?: string; q?: string; offset?: string; limit?: string };
    const offset = Math.max(0, Number(q.offset) || 0);
    const limit = Math.min(200, Math.max(1, Number(q.limit) || 60));
    const search = (q.q ?? '').trim();

    if (q.category) {
      const { complete } = await waitForCategory(pid, kind, q.category, offset + limit);
      const cat = sql.get<{ item_count: number | null }>('SELECT item_count FROM categories WHERE portal_id = ? AND kind = ? AND id = ?', [
        pid,
        kind,
        q.category,
      ]);
      if (search) {
        // Same matching and ranking as the global search, inside the category (best match first, paged).
        const scope: Scope = {
          table: 'vod_items',
          where: 'portal_id = :pid AND kind = :kind AND category_id = :cat',
          params: { pid, kind, cat: q.category },
          tieBreak: 'sort',
          groupById: false,
        };
        const { hits, total } = searchPage(scope, parseQuery(search), limit, offset);
        return { items: vodRows(hits), total, complete };
      }
      const items = sql.all(`SELECT ${VOD_COLS} FROM vod_items WHERE portal_id = :pid AND kind = :kind AND category_id = :cat ORDER BY sort LIMIT :limit OFFSET :offset`, {
        pid,
        kind,
        cat: q.category,
        limit,
        offset,
      });
      const total = cat?.item_count ?? items.length;
      return { items, total, complete };
    }

    if (!search) throw new HttpError(400, 'category or q is required');
    return { items: await searchVod(pid, kind, search, limit), total: null, complete: true };
  });

  app.get('/api/p/:pid/:kind/items/:id', async (req) => {
    const pid = pidOf(req);
    const item = sql.get('SELECT * FROM vod_items WHERE portal_id = ? AND kind = ? AND id = ? LIMIT 1', [
      pid,
      kindOf(req),
      String((req.params as any).id),
    ]);
    if (!item) throw new HttpError(404, 'Item not found');
    delete item.cmd;
    delete item.search;
    return item;
  });

  /** Seasons → episodes (see seasons.ts). */
  app.get('/api/p/:pid/:kind/items/:id/seasons', async (req) => loadSeasons(pidOf(req), kindOf(req), String((req.params as any).id)));

  // ---------- Search ----------

  app.get('/api/p/:pid/search', async (req) => {
    const pid = pidOf(req);
    const q = String((req.query as any).q ?? '').trim();
    if (q.length < 2) return { live: [], vod: [], series: [] };
    const live = searchChannels(pid, q, 60);
    const [vod, series] = await Promise.all([searchVod(pid, 'vod', q, 60), searchVod(pid, 'series', q, 60)]);
    return { live, vod, series };
  });

  // ---------- Image proxy (for http logos when the app is served over https) ----------

  app.get('/api/img', async (req, reply) => {
    const u = String((req.query as any).u ?? '');
    if (!/^https?:\/\//i.test(u)) throw new HttpError(400, 'Invalid url');
    // Not an open proxy: only hosts your portals use for logos and posters (no fetching LAN addresses).
    if (!isImageOrigin(new URL(u).origin)) throw new HttpError(403, 'Not an image host used by your portals');
    const res = await fetch(u, { headers: { 'User-Agent': STB_UA }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (!res?.ok || !res.body) throw new HttpError(404, 'Image not available');
    const type = res.headers.get('content-type') ?? '';
    if (!type.startsWith('image/')) throw new HttpError(415, 'Not an image');
    reply.header('content-type', type).header('cache-control', 'public, max-age=86400');
    return reply.send(Readable.fromWeb(res.body as any));
  });
}

/** Origins that /api/img may fetch: the portals and the hosts of stored logos and posters (cached briefly). */
export const imageOriginsCache = { ttlMs: 10 * 60_000, at: 0, set: new Set<string>() };
const ORIGIN_OF = (col: string) => `CASE WHEN instr(substr(${col}, 9), '/') > 0 THEN substr(${col}, 1, instr(substr(${col}, 9), '/') + 7) ELSE ${col} END`;

function loadImageOrigins() {
  const set = new Set<string>();
  const rows = sql.all<{ u: string }>(
    `SELECT url AS u FROM portals UNION SELECT api_url FROM portals
     UNION SELECT DISTINCT ${ORIGIN_OF('logo')} FROM channels WHERE logo LIKE 'http%'
     UNION SELECT DISTINCT ${ORIGIN_OF('poster')} FROM vod_items WHERE poster LIKE 'http%'`,
  );
  for (const { u } of rows) {
    try {
      set.add(new URL(u).origin);
    } catch {
      /* null or not a URL */
    }
  }
  Object.assign(imageOriginsCache, { at: Date.now(), set });
}

function isImageOrigin(origin: string): boolean {
  const age = Date.now() - imageOriginsCache.at;
  if (age > imageOriginsCache.ttlMs) loadImageOrigins();
  // Not known: maybe a sync just added it (reload at most every 30 s).
  else if (!imageOriginsCache.set.has(origin) && age > 30_000) loadImageOrigins();
  return imageOriginsCache.set.has(origin);
}

/** Local matches plus the portal's own search (covers categories not synced yet). */
async function searchVod(pid: number, kind: VodKind, q: string, limit: number) {
  try {
    const c = getClient(pid);
    const found = await c.vodSearch(kind, q);
    const base = c.assetBase;
    tx(() => found.forEach((it, i) => it?.id !== undefined && vodRow(pid, kind, '__search', it, i, 0, base)));
  } catch {
    /* portal search unsupported — local results only */
  }
  const hits = searchHits(
    { table: 'vod_items', where: 'portal_id = :pid AND kind = :kind', params: { pid, kind }, tieBreak: 'name COLLATE NOCASE', groupById: true },
    parseQuery(q),
    limit,
  );
  return vodRows(hits);
}

/** The listed columns of the hit rows, in hit order. */
function vodRows(hits: { rid: number }[]) {
  return inOrder(
    hits,
    sql.all(`SELECT rowid AS rid, ${VOD_COLS} FROM vod_items WHERE rowid IN (SELECT value FROM json_each(:rids))`, { rids: hits.map((h) => h.rid) }),
  );
}

/** Channels matching the query (words in any order, typo tolerant), best first, with what is on now. */
function searchChannels(pid: number, q: string, limit: number) {
  const scope: Scope = { table: 'channels', where: 'portal_id = :pid', params: { pid }, tieBreak: 'number', groupById: false };
  const hits = searchHits(scope, parseQuery(q), limit);
  return inOrder(
    hits,
    sql.all(`SELECT c.rowid AS rid, ${CHANNEL_COLS} FROM channels c ${NOW_JOIN} WHERE c.rowid IN (SELECT value FROM json_each(:rids))`, {
      rids: hits.map((h) => h.rid),
      now: nowSec(),
    }),
  );
}

/** Rows fetched by rowid, put back in hit order without the helper `rid` column. */
function inOrder(hits: { rid: number }[], rows: { rid: number }[]) {
  const byRid = new Map(rows.map((r) => [r.rid, r]));
  return hits.map(({ rid }) => {
    const { rid: _rid, ...row } = byRid.get(rid)!;
    return row;
  });
}
