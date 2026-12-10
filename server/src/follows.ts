// Followed shows: new episodes are queued for download automatically.
// Following records the episodes already out; a periodic check queues any that appear later.
import { sql } from './db.ts';
import { addDownload, type NewDownload } from './downloads.ts';
import { HttpError, nowSec } from './http.ts';
import { loadSeasons, type Episode, type Season } from './seasons.ts';
import type { VodKind } from './sync.ts';

interface FollowRow {
  portal_id: number;
  kind: VodKind;
  series_id: string;
  title: string;
  poster: string | null;
  known: string;
  created_at: number;
  checked_at: number | null;
  error: string | null;
}

export interface Follow {
  portalId: number;
  kind: VodKind;
  seriesId: string;
  title: string;
  poster: string | null;
  /** Episodes seen so far (already out when followed, or queued since). */
  episodes: number;
  createdAt: number;
  checkedAt: number | null;
  /** Why the last check failed, if it did. */
  error: string | null;
}

/** Tunables (tests shrink them). */
export const followTiming = { firstCheckMs: 60_000, everyMs: 6 * 3600_000 };

const toFollow = (r: FollowRow): Follow => ({
  portalId: r.portal_id,
  kind: r.kind,
  seriesId: r.series_id,
  title: r.title,
  poster: r.poster,
  episodes: (JSON.parse(r.known) as string[]).length,
  createdAt: r.created_at,
  checkedAt: r.checked_at,
  error: r.error,
});

/** The download for one episode, shaped exactly like the app's (VodPage `episodeItem`). */
export function episodeDownload(kind: VodKind, seriesId: string, title: string, poster: string | null, season: Season, ep: Episode): NewDownload {
  return {
    request: { kind: 'episode', seriesKind: kind, seriesId, cmd: ep.cmd, episode: ep.num, seasonId: season.id, episodeId: ep.id },
    itemId: `${seriesId}:${season.id}:${ep.num}`,
    title,
    subtitle: `${season.name} · ${ep.name}`,
    poster,
    data: {
      seriesId,
      seriesKind: kind,
      seriesName: title,
      seasonName: season.name,
      episode: ep.num,
      episodeName: ep.name,
      cmd: ep.cmd,
      seasonId: season.id,
      episodeId: ep.id,
    },
  };
}

const itemIds = (seriesId: string, seasons: Season[]) => seasons.flatMap((s) => s.episodes.map((e) => `${seriesId}:${s.id}:${e.num}`));

export function listFollows(): Follow[] {
  return sql.all<FollowRow>('SELECT * FROM follows ORDER BY created_at DESC, rowid DESC').map(toFollow);
}

/** Follows a show. Episodes already out are only remembered, not downloaded. Following again changes nothing. */
export async function followShow(portalId: number, b: { kind?: string; seriesId?: string; title?: string; poster?: string | null }): Promise<Follow> {
  const kind = b?.kind;
  if (kind !== 'series' && kind !== 'vod') throw new HttpError(400, 'kind must be series or vod');
  const seriesId = String(b.seriesId ?? '');
  const title = String(b.title ?? '').trim();
  if (!seriesId || !title) throw new HttpError(400, 'seriesId and title are required');
  if (!sql.get('SELECT 1 FROM portals WHERE id = ?', [portalId])) throw new HttpError(404, 'Portal not found');
  const existing = sql.get<FollowRow>('SELECT * FROM follows WHERE portal_id = ? AND kind = ? AND series_id = ?', [portalId, kind, seriesId]);
  if (existing) return toFollow(existing);
  const known = itemIds(seriesId, await loadSeasons(portalId, kind, seriesId, true));
  const now = nowSec();
  sql.run('INSERT INTO follows (portal_id, kind, series_id, title, poster, known, created_at, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
    portalId,
    kind,
    seriesId,
    title,
    b.poster ?? null,
    JSON.stringify(known),
    now,
    now,
  ]);
  return toFollow(sql.get<FollowRow>('SELECT * FROM follows WHERE portal_id = ? AND kind = ? AND series_id = ?', [portalId, kind, seriesId])!);
}

export function unfollowShow(portalId: number, kind: string, seriesId: string): boolean {
  return sql.run('DELETE FROM follows WHERE portal_id = ? AND kind = ? AND series_id = ?', [portalId, kind, seriesId]).changes > 0;
}

async function checkOne(r: FollowRow): Promise<number> {
  const known = new Set<string>(JSON.parse(r.known));
  let queued = 0;
  try {
    for (const season of await loadSeasons(r.portal_id, r.kind, r.series_id, true)) {
      for (const ep of season.episodes) {
        const d = episodeDownload(r.kind, r.series_id, r.title, r.poster, season, ep);
        if (known.has(d.itemId)) continue;
        addDownload(r.portal_id, d);
        known.add(d.itemId);
        queued++;
      }
    }
    sql.run('UPDATE follows SET known = ?, checked_at = ?, error = NULL WHERE portal_id = ? AND kind = ? AND series_id = ?', [
      JSON.stringify([...known]),
      nowSec(),
      r.portal_id,
      r.kind,
      r.series_id,
    ]);
  } catch (err) {
    // Keep what was queued before the error; the rest is tried at the next check.
    sql.run('UPDATE follows SET known = ?, checked_at = ?, error = ? WHERE portal_id = ? AND kind = ? AND series_id = ?', [
      JSON.stringify([...known]),
      nowSec(),
      (err as Error).message,
      r.portal_id,
      r.kind,
      r.series_id,
    ]);
  }
  return queued;
}

let checking: Promise<number> | null = null;

/** Looks for new episodes of every followed show and queues them. Returns how many were queued. */
export function checkFollows(): Promise<number> {
  checking ??= (async () => {
    let queued = 0;
    for (const r of sql.all<FollowRow>('SELECT * FROM follows ORDER BY created_at')) queued += await checkOne(r);
    return queued;
  })().finally(() => {
    checking = null;
  });
  return checking;
}

let timers: ReturnType<typeof setTimeout>[] = [];

/** Checks shortly after start, then every followTiming.everyMs. */
export function initFollows() {
  stopFollows();
  const first = setTimeout(() => void checkFollows(), followTiming.firstCheckMs);
  const every = setInterval(() => void checkFollows(), followTiming.everyMs);
  first.unref();
  every.unref();
  timers = [first, every];
}

export function stopFollows() {
  for (const t of timers) clearTimeout(t);
  timers = [];
}
