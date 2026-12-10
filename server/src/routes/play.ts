import type { FastifyInstance } from 'fastify';
import { getClient } from '../clients.ts';
import { sql } from '../db.ts';
import { HttpError, intParam } from '../http.ts';
import { cleanCmd, type StalkerClient } from '../stalker.ts';
import { createSession, handleStream } from '../stream.ts';

type PlayBody =
  | { kind: 'live'; id: string }
  | { kind: 'catchup'; channelId: string; programId: string }
  | { kind: 'vod'; id: string; start?: number }
  | {
      kind: 'episode';
      seriesKind: 'vod' | 'series';
      seriesId: string;
      /** Older portals: a cmd per season, plus the episode number. */
      cmd?: string;
      episode: number;
      /** Portals listing files per episode (has_files): no cmd, play via the episode's files. */
      seasonId?: string;
      episodeId?: string;
      start?: number;
    };

async function resolveLive(c: StalkerClient, cmd: string): Promise<string> {
  try {
    const url = await c.createLink('itv', cmd);
    if (url && !/\/\/localhost/i.test(url)) return url;
  } catch {
    /* some portals serve the stream URL directly in cmd */
  }
  return cleanCmd(cmd);
}

/** Link for a movie/episode whose files are listed separately: best quality first, via /media/file_<id>.mpg. */
async function resolveVodFile(c: StalkerClient, movieId: string, seasonId?: string, episodeId?: string): Promise<string> {
  const files = await c.vodFiles(movieId, seasonId, episodeId);
  const quality = (f: any) => Number(f.quality) || 0;
  const best = [...files].sort((a, b) => quality(b) - quality(a))[0];
  return best ? c.createLink('vod', `/media/file_${best.id}.mpg`) : '';
}

export async function playRoutes(app: FastifyInstance) {
  app.post('/api/p/:pid/play', async (req) => {
    const pid = intParam((req.params as any).pid, 'portal');
    const body = req.body as PlayBody;
    const c = getClient(pid);
    let upstream = '';
    let live = false;
    let start = 0;

    switch (body?.kind) {
      case 'live': {
        const ch = sql.get<{ cmd: string }>('SELECT cmd FROM channels WHERE portal_id = ? AND id = ?', [pid, String(body.id)]);
        if (!ch) throw new HttpError(404, 'Channel not found');
        upstream = await resolveLive(c, ch.cmd);
        live = true;
        break;
      }
      case 'catchup': {
        upstream = await c.createLink('tv_archive', `auto /media/${body.programId}.mpg`);
        break;
      }
      case 'vod': {
        const row = sql.get<{ cmd: string }>("SELECT cmd FROM vod_items WHERE portal_id = ? AND kind = 'vod' AND id = ? LIMIT 1", [pid, String(body.id)]);
        if (!row) throw new HttpError(404, 'Movie not found');
        upstream = (await c.createLink('vod', row.cmd)) || (await resolveVodFile(c, String(body.id)));
        start = Number(body.start) || 0;
        break;
      }
      case 'episode': {
        if (!body.cmd && !body.episodeId) throw new HttpError(400, 'Missing episode cmd');
        upstream = body.cmd ? await c.createLink('vod', body.cmd, String(body.episode)) : '';
        if (!upstream && body.episodeId) {
          upstream = await resolveVodFile(c, String(body.seriesId), String(body.seasonId ?? '0'), String(body.episodeId));
        }
        start = Number(body.start) || 0;
        break;
      }
      default:
        throw new HttpError(400, 'Unknown play kind');
    }

    if (!/^https?:\/\//i.test(upstream)) {
      throw new HttpError(502, `Portal returned an unplayable link: ${upstream || '(empty)'}`);
    }
    req.log.info({ pid, kind: body.kind }, 'play');
    return createSession({ portalId: pid, upstream, headers: c.streamHeaders(), live, start });
  });

  app.get('/stream/:sid/:file', handleStream);
}
