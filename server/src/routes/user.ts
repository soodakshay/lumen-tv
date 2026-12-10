import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sql } from '../db.ts';
import { HttpError, intParam, nowSec } from '../http.ts';

const pidOf = (req: FastifyRequest) => intParam((req.params as any).pid, 'portal');
const FAV_KINDS = new Set(['live', 'vod', 'series']);
const HISTORY_KINDS = new Set(['live', 'vod', 'episode']);

export async function userRoutes(app: FastifyInstance) {
  // ---------- Favorites ----------

  app.get('/api/p/:pid/favorites', async (req) => {
    const pid = pidOf(req);
    const { kind } = req.query as { kind?: string };
    if (kind) {
      return sql.all(
        'SELECT kind, item_id AS id, title AS name, poster, data FROM favorites WHERE portal_id = ? AND kind = ? ORDER BY sort, created_at',
        [pid, kind],
      );
    }
    return sql.all('SELECT kind, item_id AS id, title AS name, poster, data FROM favorites WHERE portal_id = ? ORDER BY sort, created_at', [pid]);
  });

  app.put('/api/p/:pid/favorites', async (req) => {
    const pid = pidOf(req);
    const b = req.body as { kind: string; itemId: string; title?: string; poster?: string; data?: unknown };
    if (!FAV_KINDS.has(b?.kind) || !b.itemId) throw new HttpError(400, 'kind and itemId are required');
    const max = sql.get<{ m: number | null }>('SELECT MAX(sort) AS m FROM favorites WHERE portal_id = ? AND kind = ?', [pid, b.kind]);
    sql.run(
      `INSERT INTO favorites (portal_id, kind, item_id, title, poster, data, sort) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(portal_id, kind, item_id) DO UPDATE SET title = excluded.title, poster = excluded.poster, data = excluded.data`,
      [pid, b.kind, String(b.itemId), b.title ?? null, b.poster ?? null, b.data ?? null, (max?.m ?? 0) + 1],
    );
    return { ok: true };
  });

  app.delete('/api/p/:pid/favorites/:kind/:itemId', async (req) => {
    const pid = pidOf(req);
    const { kind, itemId } = req.params as { kind: string; itemId: string };
    sql.run('DELETE FROM favorites WHERE portal_id = ? AND kind = ? AND item_id = ?', [pid, kind, itemId]);
    return { ok: true };
  });

  // ---------- Watch history / resume points ----------

  app.get('/api/p/:pid/history', async (req) => {
    const pid = pidOf(req);
    const { kind, prefix } = req.query as { kind?: string; prefix?: string };
    if (!kind || !HISTORY_KINDS.has(kind)) throw new HttpError(400, 'Invalid kind');
    const params: unknown[] = [pid, kind];
    let where = 'portal_id = ? AND kind = ?';
    if (prefix) {
      where += ' AND item_id LIKE ? ESCAPE \'\\\'';
      params.push(`${prefix.replace(/[\\%_]/g, '\\$&')}%`);
    }
    return sql.all(
      `SELECT kind, item_id AS id, title AS name, poster, data, position, duration, watched_at FROM history
       WHERE ${where} ORDER BY watched_at DESC LIMIT 300`,
      params,
    );
  });

  app.put('/api/p/:pid/history', async (req) => {
    const pid = pidOf(req);
    const b = req.body as {
      kind: string;
      itemId: string;
      title?: string;
      poster?: string;
      data?: unknown;
      position?: number;
      duration?: number;
    };
    if (!HISTORY_KINDS.has(b?.kind) || !b.itemId) throw new HttpError(400, 'kind and itemId are required');
    sql.run(
      `INSERT INTO history (portal_id, kind, item_id, title, poster, data, position, duration, watched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(portal_id, kind, item_id) DO UPDATE SET title = excluded.title, poster = excluded.poster,
         data = excluded.data, position = excluded.position, duration = excluded.duration, watched_at = excluded.watched_at`,
      [pid, b.kind, String(b.itemId), b.title ?? null, b.poster ?? null, b.data ?? null, Number(b.position) || 0, Number(b.duration) || 0, nowSec()],
    );
    return { ok: true };
  });

  /** Clear one history list (e.g. all movies, or all episodes). */
  app.delete('/api/p/:pid/history', async (req) => {
    const pid = pidOf(req);
    const { kind } = req.query as { kind?: string };
    if (!kind || !HISTORY_KINDS.has(kind)) throw new HttpError(400, 'Invalid kind');
    const res = sql.run('DELETE FROM history WHERE portal_id = ? AND kind = ?', [pid, kind]);
    return { ok: true, removed: Number(res.changes) };
  });

  app.delete('/api/p/:pid/history/:kind/:itemId', async (req) => {
    const pid = pidOf(req);
    const { kind, itemId } = req.params as { kind: string; itemId: string };
    sql.run('DELETE FROM history WHERE portal_id = ? AND kind = ? AND item_id = ?', [pid, kind, itemId]);
    return { ok: true };
  });

  // ---------- Group management (hide/show) ----------

  app.put('/api/p/:pid/categories/:kind/:id', async (req) => {
    const pid = pidOf(req);
    const { kind, id } = req.params as { kind: string; id: string };
    const { hidden } = req.body as { hidden: boolean };
    sql.run('UPDATE categories SET hidden = ? WHERE portal_id = ? AND kind = ? AND id = ?', [Boolean(hidden), pid, kind, id]);
    return { ok: true };
  });
}
