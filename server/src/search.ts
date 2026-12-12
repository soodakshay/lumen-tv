// Local search over the precomputed `search` column of channels and vod_items (see searchText.ts for its format).
import { sql } from './db.ts';
import { FUZZY_MIN, fuzzyMatches, type ParsedQuery } from './searchText.ts';

export interface Hit {
  rid: number;
  id: string;
}

/** How many prefiltered rows the typo fallback verifies in JS. */
export const FUZZY_CANDIDATES = 3000;

export interface Scope {
  table: 'channels' | 'vod_items';
  /** SQL condition limiting the rows (bound with `params`). */
  where: string;
  params: Record<string, unknown>;
  /** Tie-breaker after title length. */
  tieBreak: string;
  /** Collapse rows with the same id (a movie listed in several categories). */
  groupById: boolean;
}

const wordLike = (w: string) => `% ${w}%`;

/**
 * Hits for the query, best first. All words as word prefixes in any order; ranked: exact title, title starts with the query,
 * words in order, any order; shorter titles first. When nothing matches, the typo fallback runs.
 */
export function searchHits(scope: Scope, q: ParsedQuery, limit: number, offset = 0): Hit[] {
  return searchPage(scope, q, limit, offset).hits;
}

/** One page of hits plus the number of all matches (what paging needs). */
export function searchPage(scope: Scope, q: ParsedQuery, limit: number, offset = 0): { hits: Hit[]; total: number } {
  if (!q.words.length) return { hits: [], total: 0 };
  const params: Record<string, unknown> = { ...scope.params };
  const conds = q.words.map((w, i) => {
    params[`w${i}`] = wordLike(w);
    return `search LIKE :w${i}`;
  });
  const from = `FROM ${scope.table} WHERE ${scope.where} AND ${conds.join(' AND ')}`;
  const rows = sql.all<Hit>(
    `SELECT rowid AS rid, id ${from}${scope.groupById ? ' GROUP BY id' : ''}
     ORDER BY CASE WHEN search = :exact THEN 0 WHEN search LIKE :start THEN 1 WHEN search LIKE :ordered THEN 2 ELSE 3 END,
       length(search), ${scope.tieBreak} LIMIT :limit OFFSET :offset`,
    { ...params, exact: ` ${q.norm} `, start: ` ${q.norm}%`, ordered: q.words.map(wordLike).join(''), limit, offset },
  );
  if (!rows.length && offset === 0) return fuzzyPage(scope, q, limit, offset);
  const total = sql.get<{ n: number }>(`SELECT COUNT(${scope.groupById ? 'DISTINCT id' : '*'}) AS n ${from}`, params)!.n;
  return total ? { hits: rows, total } : fuzzyPage(scope, q, limit, offset);
}

/** One typo allowed in words of FUZZY_MIN+ characters. SQL narrows by a half of each long word (one edit spoils at most one half). */
function fuzzyPage(scope: Scope, q: ParsedQuery, limit: number, offset: number): { hits: Hit[]; total: number } {
  if (!q.words.some((w) => w.length >= FUZZY_MIN)) return { hits: [], total: 0 };
  const params: Record<string, unknown> = { ...scope.params, cap: FUZZY_CANDIDATES };
  const conds = q.words.map((w, i) => {
    if (w.length < FUZZY_MIN) {
      params[`w${i}`] = wordLike(w);
      return `search LIKE :w${i}`;
    }
    const half = Math.floor(w.length / 2);
    params[`a${i}`] = `%${w.slice(0, half)}%`;
    params[`b${i}`] = `%${w.slice(half)}%`;
    return `(search LIKE :a${i} OR search LIKE :b${i})`;
  });
  const rows = sql.all<Hit & { search: string }>(
    `SELECT rowid AS rid, id, search FROM ${scope.table} WHERE ${scope.where} AND ${conds.join(' AND ')}${scope.groupById ? ' GROUP BY id' : ''}
     ORDER BY length(search), ${scope.tieBreak} LIMIT :cap`,
    params,
  );
  const found = rows.filter((r) => fuzzyMatches(q.words, r.search));
  return { hits: found.slice(offset, offset + limit).map(({ rid, id }) => ({ rid, id })), total: found.length };
}
