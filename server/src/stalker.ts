/**
 * Client for Stalker / Ministra middleware portals (the API MAG set-top boxes use).
 *
 * Flow: handshake -> Bearer token -> get_profile (device identity) -> regular API calls.
 * Every call is GET {api}?type=..&action=..&JsHttpRequest=1-xml and returns { js: ... }.
 */
import crypto from 'node:crypto';
import { fetchFollow, HttpError, sleep } from './http.ts';

export const STB_UA =
  'Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHTML, like Gecko) MAG200 stbapp ver: 2 rev: 250 Safari/533.3';

/**
 * Box models tried, in order, when a portal answers get_profile with "Device conflict".
 * Portals remember the model an account was first used with and reject others.
 */
export const STB_MODELS = ['MAG250', 'MAG270', 'MAG254', 'MAG256', 'MAG322', 'MAG424'];

/**
 * Portals rate-limit logins (HTTP 429). modelRetryMs spaces out model attempts; rateLimitWaitMs is how
 * long to back off after a 429 when there is no Retry-After header. Tests set both to 0.
 */
export const authTiming = { modelRetryMs: 10_000, rateLimitWaitMs: 10_000 };
const MAX_RATE_LIMIT_WAIT_MS = 30_000;

export const isDeviceConflict = (profile: any) => !profile?.id && /device conflict/i.test(String(profile?.msg ?? ''));

export interface PortalCreds {
  url: string;
  mac: string;
  serial?: string | null;
  device_id?: string | null;
  device_id2?: string | null;
  signature?: string | null;
  login?: string | null;
  password?: string | null;
  timezone?: string | null;
  api_url?: string | null;
  stb_model?: string | null;
  detected_model?: string | null;
}

const hash = (alg: string, s: string) => crypto.createHash(alg).update(s).digest('hex').toUpperCase();

export function normalizeMac(input: string): string {
  const hex = String(input ?? '').replace(/[^0-9a-f]/gi, '').toUpperCase();
  if (hex.length !== 12) throw new HttpError(400, 'MAC address must have 12 hex digits, e.g. 00:1A:79:12:34:56');
  return hex.match(/../g)!.join(':');
}

export function normalizeUrl(input: string): string {
  let s = String(input ?? '').trim();
  if (!s) throw new HttpError(400, 'Portal URL is required');
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  try {
    return new URL(s).href;
  } catch {
    throw new HttpError(400, 'Invalid portal URL');
  }
}

/** Portals live at different paths; try the likely API endpoints in order. */
export function apiCandidates(portalUrl: string): string[] {
  const u = new URL(portalUrl);
  const list: string[] = [];
  if (/\.php$/i.test(u.pathname)) list.push(u.origin + u.pathname);
  const base =
    u.origin +
    u.pathname
      .replace(/\/[^/]*\.php$/i, '')
      .replace(/\/+$/, '')
      .replace(/\/server$/i, '')
      .replace(/\/c$/i, '');
  list.push(
    `${base}/portal.php`,
    `${base}/server/load.php`,
    `${u.origin}/portal.php`,
    `${u.origin}/stalker_portal/server/load.php`,
  );
  return [...new Set(list)];
}

/**
 * Device identity. Serial and signature default to what MAG boxes derive from the MAC.
 * Device IDs are never invented: they are only sent when the user configured them.
 */
export function identity(creds: PortalCreds) {
  const mac = normalizeMac(creds.mac);
  const serial = creds.serial?.trim() || hash('md5', mac).slice(0, 13);
  const deviceId = creds.device_id?.trim() || null;
  const deviceId2 = creds.device_id2?.trim() || deviceId;
  const signature = creds.signature?.trim() || hash('sha256', serial + mac);
  return { mac, serial, deviceId, deviceId2, signature };
}

class AuthError extends Error {}

export class StalkerError extends HttpError {
  constructor(message: string) {
    super(502, message);
  }
}

/** create_link responses look like "ffmpeg http://..." — strip the player prefix. */
export function cleanCmd(cmd: unknown): string {
  return typeof cmd === 'string' ? cmd.trim().replace(/^(ffmpeg|ffrt\d?|auto)\s+/i, '').trim() : '';
}

type Q = Record<string, string>;

export class StalkerClient {
  creds: PortalCreds;
  ident: ReturnType<typeof identity>;
  apiUrl: string | null;
  token: string | null = null;
  random = '';
  profile: any = null;
  lastUsed = 0;
  onApiUrl?: (url: string) => void;
  onModel?: (model: string) => void;
  /** STB model presented to the portal (stb_type, metrics.model, X-User-Agent). */
  model: string;
  private authing: Promise<void> | null = null;

  constructor(creds: PortalCreds, onApiUrl?: (url: string) => void, onModel?: (model: string) => void) {
    this.creds = { ...creds, url: normalizeUrl(creds.url) };
    this.ident = identity(creds);
    this.apiUrl = creds.api_url || null;
    this.onApiUrl = onApiUrl;
    this.onModel = onModel;
    this.model = creds.stb_model || creds.detected_model || STB_MODELS[0];
  }

  private get xUserAgent() {
    return `Model: ${this.model}; Link: WiFi`;
  }

  get timezone() {
    return this.creds.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  }

  get cookie() {
    return `mac=${encodeURIComponent(this.ident.mac)}; stb_lang=en; timezone=${encodeURIComponent(this.timezone)}`;
  }

  /** Headers to use when fetching the actual stream URLs. */
  streamHeaders(): Record<string, string> {
    return {
      'User-Agent': STB_UA,
      'X-User-Agent': this.xUserAgent,
      Cookie: this.cookie,
      Accept: '*/*',
      'Accept-Encoding': 'identity',
    };
  }

  /** Base URL of the portal install, used to resolve relative logo/poster paths. */
  get assetBase(): string {
    const api = this.apiUrl ?? this.creds.url;
    return api.replace(/\/server\/load\.php$/i, '/').replace(/\/[^/]*\.php$/i, '/');
  }

  /** Final URL (after redirects) of the last portal request, without the query string. */
  private lastApi: string | null = null;

  private async raw(api: string, params: Q, auth = true, retryOn429 = true): Promise<any> {
    const qs = new URLSearchParams({ ...params, JsHttpRequest: '1-xml' });
    const headers: Record<string, string> = {
      'User-Agent': STB_UA,
      'X-User-Agent': this.xUserAgent,
      Accept: '*/*',
      Cookie: this.cookie,
      Referer: this.creds.url,
    };
    if (auth && this.token) headers.Authorization = `Bearer ${this.token}`;

    let res: Response;
    try {
      const out = await fetchFollow(`${api}?${qs}`, { headers, signal: AbortSignal.timeout(45_000) });
      res = out.res;
      this.lastApi = out.url.split('?')[0];
    } catch (err: any) {
      throw new StalkerError(`Portal unreachable: ${err?.cause?.code || err?.message || err}`);
    }
    if (res.status === 429 && retryOn429) {
      // Back off once, honouring Retry-After (seconds), then try again.
      await res.body?.cancel();
      const retryAfter = Number(res.headers.get('retry-after')) * 1000;
      await sleep(Math.min(retryAfter || authTiming.rateLimitWaitMs, MAX_RATE_LIMIT_WAIT_MS));
      return this.raw(api, params, auth, false);
    }
    if (res.status === 429) throw new StalkerError('Portal is rate-limiting requests (HTTP 429) — wait a minute and try again');
    const text = await res.text();
    if (res.status === 401 || /authorization failed/i.test(text.slice(0, 300))) {
      throw new AuthError('Authorization failed');
    }
    if (res.status === 403) {
      throw new StalkerError('Portal refused this device (HTTP 403) — check the MAC address is registered with your provider');
    }
    if (!res.ok) throw new StalkerError(`Portal responded HTTP ${res.status}`);
    try {
      return JSON.parse(text)?.js;
    } catch {
      throw new StalkerError(`Unexpected portal response: ${text.slice(0, 120) || '(empty)'}`);
    }
  }

  /** device_id / device_id2 query params — only when configured (never derived). */
  private deviceIdParams(): Q {
    // deviceId2 falls back to deviceId, so it is set whenever any device id is configured.
    const { deviceId, deviceId2 } = this.ident;
    return deviceId2 ? { device_id: deviceId ?? '', device_id2: deviceId2 } : {};
  }

  authenticate(): Promise<void> {
    this.authing ??= this.doAuthenticate().finally(() => {
      this.authing = null;
    });
    return this.authing;
  }

  private async doAuthenticate() {
    const candidates = [...new Set([this.apiUrl, ...apiCandidates(this.creds.url)].filter(Boolean) as string[])];
    let lastErr: unknown = null;
    let found: string | null = null;
    for (const api of candidates) {
      try {
        await this.handshake(api);
        // If the portal redirected (often to another host), talk to the final URL directly.
        found = this.lastApi!; // set by raw() on every successful request
        break;
      } catch (err) {
        // Keep the most telling error: a refusal beats "not found" on a wrong path guess.
        const weak = /HTTP 404|unreachable/i.test((err as Error)?.message ?? '');
        if (!lastErr || !weak) lastErr = err;
      }
    }
    if (!found) {
      throw new StalkerError(`Could not connect to portal (${(lastErr as Error)?.message ?? 'no response'})`);
    }
    if (found !== this.apiUrl) {
      this.apiUrl = found;
      this.onApiUrl?.(found);
    }

    if (this.creds.login) {
      await this.raw(found, {
        type: 'stb',
        action: 'do_auth',
        login: this.creds.login,
        password: this.creds.password ?? '',
        ...this.deviceIdParams(),
      }).catch(() => null);
    }

    // A user-chosen model is used as-is. Otherwise try the remembered/default model first and,
    // if the portal says "Device conflict", the other common models (fresh handshake each time).
    const models = this.creds.stb_model ? [this.creds.stb_model] : [...new Set([this.model, ...STB_MODELS])];
    let profile: any;
    for (const [i, model] of models.entries()) {
      if (i > 0) {
        await sleep(authTiming.modelRetryMs);
        await this.handshake(found);
      }
      this.model = model;
      profile = await this.getProfile(found);
      if (!isDeviceConflict(profile)) break;
    }
    if (isDeviceConflict(profile)) {
      throw new StalkerError(
        `${profile.msg} — the portal rejected STB model ${models.join(', ')}. ` +
          'Pick the model your other app or box uses under Advanced → STB model.',
      );
    }
    if (profile && profile.status !== undefined && Number(profile.status) !== 0 && !profile.id) {
      throw new StalkerError(profile.msg || `Portal rejected this device (status ${profile.status})`);
    }
    if (profile?.blocked === '1' || profile?.blocked === 1) throw new StalkerError('This MAC is blocked by the portal');
    this.profile = profile;
    if (!this.creds.stb_model && this.model !== this.creds.detected_model) {
      this.creds.detected_model = this.model;
      this.onModel?.(this.model);
    }
  }

  private async handshake(api: string) {
    this.token = null;
    const js = await this.raw(api, { type: 'stb', action: 'handshake', token: '', prehash: '0' }, false);
    if (!js?.token) throw new StalkerError('Handshake returned no token');
    this.token = String(js.token);
    this.random = String(js.random ?? '');
  }

  private getProfile(api: string) {
    const { mac, serial, deviceId, signature } = this.ident;
    return this.raw(api, {
      type: 'stb',
      action: 'get_profile',
      hd: '1',
      ver: 'ImageDescription: 0.2.18-r23-250; ImageDate: Thu Sep 13 11:31:16 EEST 2018; PORTAL version: 5.6.2; API Version: JS API version: 343; STB API version: 146; Player Engine version: 0x58c',
      num_banks: '2',
      sn: serial,
      stb_type: this.model,
      client_type: 'STB',
      image_version: '218',
      video_out: 'hdmi',
      ...this.deviceIdParams(),
      signature,
      auth_second_step: '1',
      hw_version: '1.7-BD-00',
      not_valid_token: '0',
      metrics: JSON.stringify({ mac, sn: serial, type: 'STB', model: this.model, ...(deviceId ? { uid: deviceId } : {}), random: this.random }),
      hw_version_2: hash('sha1', mac).toLowerCase(),
      timestamp: String(Math.floor(Date.now() / 1000)),
      api_signature: '262',
      prehash: '',
    });
  }

  async call(params: Q): Promise<any> {
    this.lastUsed = Date.now();
    if (!this.token || !this.apiUrl) await this.authenticate();
    try {
      return await this.raw(this.apiUrl!, params);
    } catch (err) {
      if (!(err instanceof AuthError)) throw err;
      this.token = null;
      await this.authenticate();
      try {
        return await this.raw(this.apiUrl!, params);
      } catch (e) {
        if (e instanceof AuthError) throw new StalkerError('Portal authorization failed — check MAC / serial');
        throw e;
      }
    }
  }

  /** Fetch every page of a get_ordered_list style endpoint. */
  async paged(
    params: Q,
    opts: { concurrency?: number; maxPages?: number; onPage?: (items: any[], page: number, perPage: number, total: number) => void } = {},
  ): Promise<any[]> {
    const { concurrency = 3, maxPages = 5000, onPage } = opts;
    const first = await this.call({ ...params, p: '1' });
    const data: any[] = Array.isArray(first?.data) ? first.data : [];
    const total = Number(first?.total_items ?? data.length) || 0;
    const per = Number(first?.max_page_items ?? data.length) || data.length;
    onPage?.(data, 1, per, total);
    if (!per || data.length >= total) return data;

    const pages = Math.min(Math.ceil(total / per), maxPages);
    const results: any[][] = [];
    let next = 2;
    const worker = async () => {
      while (next <= pages) {
        const p = next++;
        const js = await this.call({ ...params, p: String(p) }).catch(() => null);
        const items = Array.isArray(js?.data) ? js.data : [];
        results[p] = items;
        onPage?.(items, p, per, total);
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
    for (let p = 2; p <= pages; p++) data.push(...(results[p] ?? []));
    return data;
  }

  accountInfo(): Promise<any> {
    return this.call({ type: 'account_info', action: 'get_main_info' }).catch(() => null);
  }

  async liveGenres(): Promise<any[]> {
    const js = await this.call({ type: 'itv', action: 'get_genres' });
    return Array.isArray(js) ? js : [];
  }

  async allChannels(): Promise<any[]> {
    try {
      const js = await this.call({ type: 'itv', action: 'get_all_channels' });
      if (Array.isArray(js?.data) && js.data.length) return js.data;
    } catch {
      /* fall back to paging */
    }
    return this.paged({ type: 'itv', action: 'get_ordered_list', genre: '*', fav: '0', sortby: 'number', hd: '0' });
  }

  async createLink(type: 'itv' | 'vod' | 'tv_archive', cmd: string, series = ''): Promise<string> {
    const js = await this.call({
      type,
      action: 'create_link',
      cmd,
      series,
      forced_storage: 'undefined',
      disable_ad: '0',
      download: '0',
      force_ch_link_check: '0',
    });
    return cleanCmd(js?.cmd);
  }

  /**
   * Video files of a movie (or of one episode) on portals that list them separately (has_files=1).
   * The movie's own `/media/<id>.mpg` cmd answers create_link with "nothing_to_play", and episodes have no cmd.
   */
  async vodFiles(movieId: string, seasonId = '0', episodeId = '0'): Promise<any[]> {
    const js = await this.call({ type: 'vod', action: 'get_ordered_list', movie_id: movieId, season_id: seasonId, episode_id: episodeId, p: '1' });
    return Array.isArray(js?.data) ? js.data : [];
  }

  /** Bulk EPG: { [channelId]: Program[] } */
  async epgInfo(hours: number): Promise<Record<string, any[]>> {
    const js = await this.call({ type: 'itv', action: 'get_epg_info', period: String(hours) });
    const data = js?.data ?? js;
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  }

  async shortEpg(channelId: string, size = 10): Promise<any[]> {
    const js = await this.call({ type: 'itv', action: 'get_short_epg', ch_id: channelId, size: String(size) });
    return Array.isArray(js) ? js : Array.isArray(js?.data) ? js.data : [];
  }

  async vodCategories(kind: 'vod' | 'series'): Promise<any[]> {
    const js = await this.call({ type: kind, action: 'get_categories' });
    return Array.isArray(js) ? js : [];
  }

  vodList(kind: 'vod' | 'series', categoryId: string, onPage?: (items: any[], page: number, per: number, total: number) => void) {
    return this.paged(
      { type: kind, action: 'get_ordered_list', category: categoryId, genre: '*', sortby: 'added', fav: '0', hd: '0' },
      { onPage },
    );
  }

  async vodSearch(kind: 'vod' | 'series', query: string): Promise<any[]> {
    return this.paged(
      { type: kind, action: 'get_ordered_list', category: '*', genre: '*', sortby: 'added', search: query, fav: '0', hd: '0' },
      { maxPages: 3 },
    );
  }

  seriesSeasons(kind: 'vod' | 'series', movieId: string): Promise<any[]> {
    return this.paged({ type: kind, action: 'get_ordered_list', movie_id: movieId, season_id: '0', episode_id: '0' });
  }

  seasonEpisodes(kind: 'vod' | 'series', movieId: string, seasonId: string): Promise<any[]> {
    return this.paged({ type: kind, action: 'get_ordered_list', movie_id: movieId, season_id: seasonId, episode_id: '0' });
  }

  watchdog() {
    return this.call({ type: 'watchdog', action: 'get_events', init: '0', cur_play_type: '1', event_active_id: '0' });
  }
}
