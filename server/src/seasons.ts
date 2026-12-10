// Seasons → episodes for a series, shared by the API route and the follow checker (follows.ts).
import { getClient } from './clients.ts';
import { sql } from './db.ts';
import { HttpError } from './http.ts';
import type { VodKind } from './sync.ts';

export interface Episode {
  num: number;
  name: string;
  cmd: string;
  /** Set on portals that list files per episode (played by id when cmd is empty). */
  id?: string;
}
export interface Season {
  id: string;
  name: string;
  episodes: Episode[];
}

/** Seasons per series, cached 30 min. Bounded: oldest entry evicted past SEASONS_CACHE_MAX. */
export const seasonsCache = new Map<string, { at: number; data: Season[] }>();
export const SEASONS_CACHE_MAX = 200;

/**
 * Handles both "series" portals and "vod" items carrying an episode list.
 * `fresh` skips the cache (the follow checker must see new episodes).
 */
export async function loadSeasons(pid: number, kind: VodKind, id: string, fresh = false): Promise<Season[]> {
  const item = sql.get<{ cmd: string; extra: string | null }>('SELECT cmd, extra FROM vod_items WHERE portal_id = ? AND kind = ? AND id = ? LIMIT 1', [
    pid,
    kind,
    id,
  ]);
  if (!item) throw new HttpError(404, 'Item not found');
  const extra = JSON.parse(item.extra || '{}');
  if (Array.isArray(extra.series) && extra.series.length) {
    return [{ id: '1', name: 'Season 1', episodes: extra.series.map((n: number) => ({ num: n, name: `Episode ${n}`, cmd: item.cmd })) }];
  }
  if (kind === 'vod' && !extra.isSeries) return [];

  const key = `${pid}|${kind}|${id}`;
  const cached = seasonsCache.get(key);
  if (!fresh && cached && Date.now() - cached.at < 30 * 60_000) return cached.data;

  const c = getClient(pid);
  const seasons = await c.seriesSeasons(kind, id);
  const out: Season[] = [];
  for (const s of seasons) {
    let episodes: Episode[] = Array.isArray(s.series) ? s.series.map((n: unknown) => ({ num: Number(n), name: `Episode ${n}`, cmd: s.cmd })) : [];
    if (!episodes.length) {
      const eps = await c.seasonEpisodes(kind, id, String(s.id)).catch(() => []);
      // Episodes without a cmd (has_files portals) are played by id via their file list.
      episodes = eps
        .map((e: any, i: number) => {
          const num = Number(e.series_number ?? e.episode ?? i + 1);
          return { num, name: String(e.name ?? `Episode ${num}`), cmd: e.cmd ?? '', id: String(e.id ?? '') };
        })
        .sort((a: Episode, b: Episode) => a.num - b.num);
    }
    out.push({ id: String(s.id), name: String(s.name ?? `Season ${out.length + 1}`), episodes });
  }
  seasonsCache.delete(key);
  if (seasonsCache.size >= SEASONS_CACHE_MAX) seasonsCache.delete(seasonsCache.keys().next().value!);
  seasonsCache.set(key, { at: Date.now(), data: out });
  return out;
}
