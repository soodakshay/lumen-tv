/**
 * In-process fake Stalker/Ministra portal for tests.
 *
 * API:  {base}/stalker_portal/server/load.php   (or {base}/portal.php when state.layout === 'portal')
 * Streams (require the MAG user agent):
 *   /live/hls/<id>.m3u8   HLS playlist (relative seg, absolute-path seg, AES key URI)
 *   /live/hls/<name>.ts   segment bytes       /live/hls/key.bin  key bytes
 *   /live/ts/<id>         raw "TS" bytes
 *   /movie/<name>.mp4     1000-byte file with Range support
 *   /logo/<n>.png, /poster/<n>.jpg  image/png bytes;  /notimage  text/plain
 *
 * Mutate `portal.state` inside a test to change behaviour; `portal.calls` records "type.action" per API call.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export type Override = unknown | ((q: Record<string, string>) => unknown);
export type Failure = 'http500' | 'http403' | 'http401' | 'badjson' | 'empty' | 'authfail' | 'destroy';

export interface MockState {
  mac: string;
  token: string;
  layout: 'stalker' | 'portal';
  requireUa: boolean;
  /** When set, get_profile answers "Device conflict" unless stb_type is this model (like a bound account). */
  boundModel: string | null;
  /** Next N API requests answer HTTP 429 (with Retry-After when rateLimitRetryAfter is set). */
  rateLimitNext: number;
  rateLimitRetryAfter: string | null;
  /** Returned by stb.get_profile */
  profile: unknown;
  /** Next N authorized API calls answer "Authorization failed." (simulates token expiry). */
  authFailNext: number;
  /** Per "type.action" failure modes. */
  fail: Record<string, Failure>;
  /** Per "type.action" response overrides: value is returned as `js` (functions get the query). */
  responses: Record<string, Override>;
  perPage: number;
  genres: unknown[];
  channels: any[];
  movies: any[];
  series: any[];
  seasons: any[];
  /** Movies whose files are listed separately (has_files): their own cmd gives "nothing_to_play". */
  vodFiles: Record<string, any[]>;
  accountInfo: unknown;
}

export interface MockPortal {
  base: string;
  /** URL a user would type, e.g. http://127.0.0.1:1234/stalker_portal/c/ */
  url: string;
  state: MockState;
  calls: string[];
  requests: { query: Record<string, string>; headers: http.IncomingHttpHeaders; path: string }[];
  close: () => Promise<void>;
}

export const MOCK_MAC = '00:1A:79:AA:BB:CC';

export function defaultState(base: string): MockState {
  return {
    mac: MOCK_MAC,
    token: 'TESTTOKEN123',
    layout: 'stalker',
    requireUa: true,
    boundModel: null,
    rateLimitNext: 0,
    rateLimitRetryAfter: null,
    profile: { id: 1, status: 0 },
    authFailNext: 0,
    fail: {},
    responses: {},
    perPage: 14,
    genres: [
      { id: '*', title: 'All' },
      { id: '1', title: 'News' },
      { id: '2', title: 'Sports' },
    ],
    channels: Array.from({ length: 6 }, (_, i) => ({
      id: String(100 + i),
      name: `Channel ${i + 1}`,
      number: String(i + 1),
      cmd: `ffmpeg http://localhost/ch/${100 + i}`,
      logo: i === 0 ? '' : i === 1 ? `${base}/logo/1.png` : i === 2 ? '/stalker_portal/misc/logos/320/102.png' : '103.png',
      tv_genre_id: String((i % 2) + 1),
      tv_archive: i < 2 ? '1' : '0',
      tv_archive_duration: i < 2 ? '72' : '0',
    })),
    movies: Array.from({ length: 30 }, (_, i) => ({
      id: String(5000 + i),
      name: `Movie ${i + 1}`,
      year: '2024',
      description: 'A movie.',
      rating_imdb: '7.1',
      screenshot_uri: `${base}/poster/${i}.jpg`,
      cmd: `/media/file_${5000 + i}.mpg`,
      genres_str: 'Drama',
      time: '95',
    })),
    series: [{ id: '9001:9001', name: 'Show One', description: 'A show', cmd: 'x', screenshot_uri: '/poster/s.jpg' }],
    vodFiles: {},
    seasons: [
      { id: '9001:1', name: 'Season 1', series: [1, 2, 3], cmd: 'season1cmd' },
      { id: '9001:2', name: 'Season 2', series: [1, 2], cmd: 'season2cmd' },
    ],
    accountInfo: { phone: '2027-01-31' },
  };
}

function epgFor(channels: any[]) {
  const now = Math.floor(Date.now() / 1000);
  const data: Record<string, unknown[]> = {};
  for (const ch of channels.slice(0, 3)) {
    data[ch.id] = Array.from({ length: 4 }, (_, k) => ({
      id: `${ch.id}${k}`,
      ch_id: ch.id,
      name: `Show ${k} on ${ch.name}`,
      descr: 'Program description',
      start_timestamp: now - 3600 + k * 1800,
      stop_timestamp: now - 3600 + (k + 1) * 1800,
    }));
  }
  return data;
}

export async function startMockPortal(customize?: (s: MockState) => void): Promise<MockPortal> {
  const calls: string[] = [];
  const requests: MockPortal['requests'] = [];
  let state!: MockState;

  const server = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    const q = Object.fromEntries(u.searchParams);
    const send = (status: number, body: string, type = 'application/json') => {
      res.writeHead(status, { 'content-type': type });
      res.end(body);
    };
    const js = (body: unknown) => send(200, JSON.stringify({ js: body }));
    const paged = (list: unknown[], p: string) => {
      const n = Number(p) || 1;
      js({ total_items: list.length, max_page_items: state.perPage, data: list.slice((n - 1) * state.perPage, n * state.perPage) });
    };

    const apiPath = state.layout === 'stalker' ? '/stalker_portal/server/load.php' : '/portal.php';
    if (u.pathname === apiPath) {
      const key = `${q.type}.${q.action}`;
      calls.push(key);
      requests.push({ query: q, headers: req.headers, path: u.pathname });
      if (state.requireUa && !String(req.headers['user-agent']).includes('MAG200')) return send(403, 'bad ua', 'text/plain');
      if (!String(req.headers.cookie ?? '').includes(encodeURIComponent(state.mac))) return send(403, 'bad mac', 'text/plain');

      if (state.rateLimitNext > 0) {
        state.rateLimitNext--;
        res.writeHead(429, { 'content-type': 'text/plain', ...(state.rateLimitRetryAfter ? { 'retry-after': state.rateLimitRetryAfter } : {}) });
        return res.end('Too Many Requests');
      }
      const failure = state.fail[key];
      if (failure === 'http500') return send(500, 'boom', 'text/plain');
      if (failure === 'http403') return send(403, 'forbidden', 'text/plain');
      if (failure === 'http401') return send(401, 'unauthorized', 'text/plain');
      if (failure === 'badjson') return send(200, '<html>not json</html>', 'text/html');
      if (failure === 'empty') return send(200, '', 'text/plain');
      if (failure === 'authfail') return send(200, 'Authorization failed.', 'text/plain');
      if (failure === 'destroy') return req.socket.destroy();

      if (q.action === 'handshake') return js({ token: state.token, random: 'rnd' });
      if (req.headers.authorization !== `Bearer ${state.token}`) return send(200, 'Authorization failed.', 'text/plain');
      if (state.authFailNext > 0) {
        state.authFailNext--;
        return send(200, 'Authorization failed.', 'text/plain');
      }

      if (key in state.responses) {
        const o = state.responses[key];
        return js(typeof o === 'function' ? (o as (q: Record<string, string>) => unknown)(q) : o);
      }

      switch (key) {
        case 'stb.get_profile':
          if (state.boundModel && q.stb_type !== state.boundModel) {
            return js({ status: 1, msg: 'Device conflict - device_id mismatch', block_msg: 'Device conflict' });
          }
          return js(state.profile);
        case 'stb.do_auth':
          return js(true);
        case 'account_info.get_main_info':
          return js(state.accountInfo);
        case 'itv.get_genres':
          return js(state.genres);
        case 'itv.get_all_channels':
          return js({ total_items: state.channels.length, data: state.channels });
        case 'itv.get_ordered_list':
          return paged(state.channels, q.p);
        case 'itv.create_link': {
          const id = q.cmd.match(/(\d+)$/)?.[1] ?? '0';
          return js({ cmd: `ffmpeg ${base}/live/hls/${id}.m3u8` });
        }
        case 'itv.get_epg_info':
          return js({ data: epgFor(state.channels) });
        case 'itv.get_short_epg': {
          const now = Math.floor(Date.now() / 1000);
          return js([
            { id: 's1', ch_id: q.ch_id, name: 'Short EPG now', start_timestamp: now - 600, stop_timestamp: now + 1200 },
            { id: 's2', ch_id: q.ch_id, name: 'Short EPG next', start_timestamp: now + 1200, stop_timestamp: now + 3000 },
          ]);
        }
        case 'vod.get_categories':
          return js([
            { id: '*', title: 'All' },
            { id: '10', title: 'Action' },
          ]);
        case 'series.get_categories':
          return js([{ id: '20', title: 'Drama Series' }]);
        case 'vod.get_ordered_list': {
          if (q.movie_id) return paged(state.vodFiles[[q.movie_id, q.season_id, q.episode_id].filter((x) => x && x !== '0').join(':')] ?? [], q.p);
          const list = q.search ? state.movies.filter((m) => m.name.toLowerCase().includes(q.search.toLowerCase())) : state.movies;
          return paged(list, q.p);
        }
        case 'series.get_ordered_list':
          if (q.movie_id && q.season_id && q.season_id !== '0') {
            return paged([{ id: 'e1', name: 'Pilot', series_number: 1, cmd: 'ep1cmd' }, { id: 'e2', cmd: 'ep2cmd' }], q.p);
          }
          if (q.movie_id) return paged(state.seasons, q.p);
          return paged(q.search ? state.series.filter((s) => s.name.toLowerCase().includes(q.search.toLowerCase())) : state.series, q.p);
        case 'vod.create_link':
          if (/^\/media\/([^/]+)\.mpg$/.exec(q.cmd)?.[1]! in state.vodFiles) return js({ id: 0, cmd: '', error: 'nothing_to_play' });
          return js({ cmd: `ffmpeg ${base}/movie/${encodeURIComponent(q.cmd)}_${q.series || 0}.mp4` });
        case 'tv_archive.create_link':
          return js({ cmd: `ffmpeg ${base}/live/hls/archive.m3u8` });
        case 'watchdog.get_events':
          return js({ data: {} });
        default:
          return js(null);
      }
    }

    // ---- streams & images ----
    if (u.pathname.startsWith('/logo/') || u.pathname.startsWith('/poster/')) return send(200, 'PNGDATA', 'image/png');
    if (u.pathname === '/notimage') return send(200, 'hello', 'text/plain');
    if (state.requireUa && !String(req.headers['user-agent']).includes('MAG200')) return send(403, 'stream needs STB UA', 'text/plain');
    if (/^\/live\/hls\/[^/]+\.m3u8$/.test(u.pathname)) {
      return send(
        200,
        '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n\n#EXTINF:4,\nseg1.ts\n#EXTINF:4,\n/abs/seg2.ts\n',
        'application/vnd.apple.mpegurl',
      );
    }
    if (u.pathname.endsWith('.ts') || u.pathname.endsWith('.bin')) return send(200, `SEGMENT:${u.pathname}`, 'video/mp2t');
    if (u.pathname.startsWith('/live/ts/')) return send(200, 'G'.repeat(188 * 4), 'video/mp2t');
    if (u.pathname.startsWith('/movie/')) {
      const body = Buffer.alloc(1000, 1);
      const range = String(req.headers.range ?? '').match(/bytes=(\d+)-(\d*)/);
      if (range) {
        const s = Number(range[1]);
        const e = range[2] ? Number(range[2]) : body.length - 1;
        res.writeHead(206, {
          'content-type': 'video/mp4',
          'content-range': `bytes ${s}-${e}/${body.length}`,
          'content-length': e - s + 1,
          'accept-ranges': 'bytes',
        });
        return res.end(body.subarray(s, e + 1));
      }
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': body.length, 'accept-ranges': 'bytes' });
      return res.end(body);
    }
    send(404, 'not found', 'text/plain');
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  state = defaultState(base);
  customize?.(state);
  return {
    base,
    url: `${base}/stalker_portal/c/`,
    state,
    calls,
    requests,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
