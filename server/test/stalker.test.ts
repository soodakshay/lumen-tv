import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { HttpError } from '../src/http.ts';
import {
  STB_UA,
  StalkerClient,
  STB_MODELS,
  authTiming,
  isDeviceConflict,
  StalkerError,
  apiCandidates,
  cleanCmd,
  identity,
  normalizeMac,
  normalizeUrl,
  type PortalCreds,
} from '../src/stalker.ts';
import { MOCK_MAC, type MockPortal, startMockPortal } from './helpers/mockPortal.ts';

const H = (alg: string, s: string) => crypto.createHash(alg).update(s).digest('hex').toUpperCase();

let portal: MockPortal;
beforeEach(async () => {
  portal = await startMockPortal();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await portal.close();
});

const STALKER_API = () => `${portal.base}/stalker_portal/server/load.php`;
const make = (extra: Partial<PortalCreds> = {}, onApiUrl?: (u: string) => void) =>
  new StalkerClient({ url: portal.url, mac: MOCK_MAC, timezone: 'Europe/London', ...extra }, onApiUrl);
const queries = (key: string) => portal.requests.filter((r) => `${r.query.type}.${r.query.action}` === key);

/** Replace global fetch: handler gets the parsed request URL and returns a JSON body (or a Response). */
function stubFetch(handler: (q: URLSearchParams, url: URL) => unknown) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const u = new URL(String(input));
    const r = handler(u.searchParams, u);
    return r instanceof Response ? r : Response.json(r);
  });
}

async function rejection(p: Promise<unknown>): Promise<HttpError> {
  try {
    await p;
  } catch (err) {
    return err as HttpError;
  }
  throw new Error('expected promise to reject');
}

// ---------------------------------------------------------------------------------------------
describe('helpers', () => {
  test('normalizeMac accepts any separator/case and formats as XX:XX:..', () => {
    expect(normalizeMac('00-1a-79-aa-bb-cc')).toBe('00:1A:79:AA:BB:CC');
    expect(normalizeMac(' 001a79aabbcc ')).toBe('00:1A:79:AA:BB:CC');
  });

  test.each([['00:1A:79'], ['zz:zz:zz:zz:zz:zz'], [''], [undefined as unknown as string], ['00:1A:79:AA:BB:CC:DD']])(
    'normalizeMac rejects %j',
    (input) => {
      const err = (() => {
        try {
          normalizeMac(input);
        } catch (e) {
          return e as HttpError;
        }
      })();
      expect(err).toBeInstanceOf(HttpError);
      expect(err!.statusCode).toBe(400);
      expect(err!.message).toMatch(/12 hex digits/);
    },
  );

  test('normalizeUrl trims, adds http:// and normalizes', () => {
    expect(normalizeUrl('  example.com/c/ ')).toBe('http://example.com/c/');
    expect(normalizeUrl('HTTPS://Example.COM')).toBe('https://example.com/');
    expect(normalizeUrl('http://h:8080/stalker_portal/c')).toBe('http://h:8080/stalker_portal/c');
  });

  test('normalizeUrl rejects empty and invalid URLs', () => {
    for (const v of ['', '   ', undefined as unknown as string]) expect(() => normalizeUrl(v)).toThrow('Portal URL is required');
    expect(() => normalizeUrl('http://exa mple.com')).toThrow('Invalid portal URL');
    try {
      normalizeUrl('http://');
    } catch (err) {
      expect((err as HttpError).statusCode).toBe(400);
    }
  });

  test('apiCandidates for a /c/ URL', () => {
    expect(apiCandidates('http://h:1/stalker_portal/c/')).toEqual([
      'http://h:1/stalker_portal/portal.php',
      'http://h:1/stalker_portal/server/load.php',
      'http://h:1/portal.php',
    ]);
  });

  test('apiCandidates puts an explicit .php endpoint first', () => {
    expect(apiCandidates('http://h/stalker_portal/server/load.php')).toEqual([
      'http://h/stalker_portal/server/load.php',
      'http://h/stalker_portal/portal.php',
      'http://h/portal.php',
    ]);
    expect(apiCandidates('http://h/portal.php?x=1')).toEqual([
      'http://h/portal.php',
      'http://h/server/load.php',
      'http://h/stalker_portal/server/load.php',
    ]);
  });

  test('apiCandidates for a bare host', () => {
    expect(apiCandidates('http://h/')).toEqual(['http://h/portal.php', 'http://h/server/load.php', 'http://h/stalker_portal/server/load.php']);
  });

  test('identity derives serial/signature from the MAC by default but never invents device ids', () => {
    const mac = '00:1A:79:AA:BB:CC';
    const serial = H('md5', mac).slice(0, 13);
    expect(identity({ url: 'x', mac: '001a79aabbcc' })).toEqual({
      mac,
      serial,
      deviceId: null,
      deviceId2: null,
      signature: H('sha256', serial + mac),
    });
    // whitespace-only / null values fall back to the defaults too
    expect(identity({ url: 'x', mac, serial: '  ', device_id: null, device_id2: '', signature: ' ' })).toEqual(identity({ url: 'x', mac }));
  });

  test('identity uses (trimmed) user overrides', () => {
    expect(identity({ url: 'x', mac: MOCK_MAC, serial: ' SER ', device_id: ' D1 ', device_id2: 'D2', signature: 'SIG ' })).toEqual({
      mac: MOCK_MAC,
      serial: 'SER',
      deviceId: 'D1',
      deviceId2: 'D2',
      signature: 'SIG',
    });
    // device_id2 defaults to device_id; signature derives from the custom serial
    const id = identity({ url: 'x', mac: MOCK_MAC, serial: 'SER', device_id: 'D1' });
    expect(id.deviceId2).toBe('D1');
    expect(id.signature).toBe(H('sha256', 'SER' + MOCK_MAC));
  });

  test('cleanCmd strips player prefixes', () => {
    expect(cleanCmd('ffmpeg http://a/b')).toBe('http://a/b');
    expect(cleanCmd('  FFRT3   http://a/b ')).toBe('http://a/b');
    expect(cleanCmd('ffrt http://a')).toBe('http://a');
    expect(cleanCmd('auto http://a')).toBe('http://a');
    expect(cleanCmd('http://plain')).toBe('http://plain');
    expect(cleanCmd(42)).toBe('');
    expect(cleanCmd(undefined)).toBe('');
  });

  test('StalkerError is a 502 HttpError', () => {
    const e = new StalkerError('x');
    expect(e).toBeInstanceOf(HttpError);
    expect(e.statusCode).toBe(502);
    expect(e.message).toBe('x');
  });
});

// ---------------------------------------------------------------------------------------------
describe('StalkerClient basics', () => {
  test('constructor normalizes the URL and identity, keeps a known api_url', () => {
    const c = new StalkerClient({ url: 'portal.example/c/', mac: '001a79aabbcc', api_url: 'http://portal.example/portal.php' });
    expect(c.creds.url).toBe('http://portal.example/c/');
    expect(c.ident.mac).toBe('00:1A:79:AA:BB:CC');
    expect(c.apiUrl).toBe('http://portal.example/portal.php');
    expect(c.token).toBeNull();
    expect(new StalkerClient({ url: 'h', mac: MOCK_MAC }).apiUrl).toBeNull();
    expect(() => new StalkerClient({ url: 'h', mac: 'bad' })).toThrow(HttpError);
  });

  test('timezone: creds value, else system zone, else UTC', () => {
    expect(make().timezone).toBe('Europe/London');
    const sys = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(make({ timezone: null }).timezone).toBe(sys);
    vi.spyOn(Intl, 'DateTimeFormat').mockReturnValue({ resolvedOptions: () => ({}) } as unknown as Intl.DateTimeFormat);
    expect(make({ timezone: '' }).timezone).toBe('UTC');
  });

  test('cookie and streamHeaders', () => {
    const c = make();
    expect(c.cookie).toBe('mac=00%3A1A%3A79%3AAA%3ABB%3ACC; stb_lang=en; timezone=Europe%2FLondon');
    expect(c.streamHeaders()).toEqual({
      'User-Agent': STB_UA,
      'X-User-Agent': 'Model: MAG250; Link: WiFi',
      Cookie: c.cookie,
      Accept: '*/*',
      'Accept-Encoding': 'identity',
    });
  });

  test('assetBase strips the API script from apiUrl, or falls back to the portal URL', () => {
    expect(new StalkerClient({ url: 'http://h/stalker_portal/c/', mac: MOCK_MAC }).assetBase).toBe('http://h/stalker_portal/c/');
    expect(new StalkerClient({ url: 'http://h/c/', mac: MOCK_MAC, api_url: 'http://h/stalker_portal/server/load.php' }).assetBase).toBe(
      'http://h/stalker_portal/',
    );
    expect(new StalkerClient({ url: 'http://h/c/', mac: MOCK_MAC, api_url: 'http://h/portal.php' }).assetBase).toBe('http://h/');
  });
});

// ---------------------------------------------------------------------------------------------
describe('authentication', () => {
  test('discovers the API, handshakes, sends the profile and reports the api url', async () => {
    const onApiUrl = vi.fn();
    const c = make({}, onApiUrl);
    expect(await c.liveGenres()).toEqual(portal.state.genres);

    expect(portal.calls).toEqual(['stb.handshake', 'stb.get_profile', 'itv.get_genres']);
    expect(c.apiUrl).toBe(STALKER_API());
    expect(onApiUrl).toHaveBeenCalledExactlyOnceWith(STALKER_API());
    expect(c.token).toBe('TESTTOKEN123');
    expect(c.random).toBe('rnd');
    expect(c.profile).toEqual({ id: 1, status: 0 });
    expect(c.lastUsed).toBeGreaterThan(Date.now() - 5000);

    const [hs, prof, genres] = portal.requests;
    expect(hs.headers.authorization).toBeUndefined();
    expect(hs.query).toMatchObject({ type: 'stb', action: 'handshake', token: '', prehash: '0', JsHttpRequest: '1-xml' });
    expect(hs.headers).toMatchObject({ 'user-agent': STB_UA, 'x-user-agent': 'Model: MAG250; Link: WiFi', referer: portal.url, cookie: c.cookie });

    const id = c.ident;
    expect(prof.headers.authorization).toBe('Bearer TESTTOKEN123');
    expect(prof.query).toMatchObject({
      sn: id.serial,
      signature: id.signature,
      stb_type: 'MAG250',
      hw_version_2: H('sha1', id.mac).toLowerCase(),
    });
    // No device ids configured → none sent (not even derived ones), and no uid in metrics.
    expect(prof.query).not.toHaveProperty('device_id');
    expect(prof.query).not.toHaveProperty('device_id2');
    expect(JSON.parse(prof.query.metrics)).toEqual({ mac: id.mac, sn: id.serial, type: 'STB', model: 'MAG250', random: 'rnd' });
    expect(Math.abs(Number(prof.query.timestamp) - Date.now() / 1000)).toBeLessThan(10);
    expect(genres.headers.authorization).toBe('Bearer TESTTOKEN123');

    // token is reused for later calls
    await c.vodCategories('vod');
    expect(portal.calls.filter((k) => k === 'stb.handshake')).toHaveLength(1);
  });

  test('a known api_url is tried first and not re-reported', async () => {
    const onApiUrl = vi.fn();
    const c = make({ url: `${portal.base}/somewhere/else/`, api_url: STALKER_API() }, onApiUrl);
    await c.authenticate();
    expect(onApiUrl).not.toHaveBeenCalled();
    expect(c.apiUrl).toBe(STALKER_API());
    expect(portal.requests[0].path).toBe('/stalker_portal/server/load.php');
  });

  test('works without an onApiUrl callback and finds /portal.php layouts', async () => {
    portal.state.layout = 'portal';
    const c = make();
    await c.authenticate();
    expect(c.apiUrl).toBe(`${portal.base}/portal.php`);
    expect(c.assetBase).toBe(`${portal.base}/`);
  });

  test('concurrent callers share a single authentication', async () => {
    const c = make();
    const [genres, cats] = await Promise.all([c.liveGenres(), c.vodCategories('series')]);
    expect(genres).toHaveLength(3);
    expect(cats).toEqual([{ id: '20', title: 'Drama Series' }]);
    expect(portal.calls.filter((k) => k === 'stb.handshake')).toHaveLength(1);
    expect(portal.calls.filter((k) => k === 'stb.get_profile')).toHaveLength(1);
    // a later authenticate() starts a fresh round
    await c.authenticate();
    expect(portal.calls.filter((k) => k === 'stb.handshake')).toHaveLength(2);
  });

  test('do_auth is sent when a login is configured', async () => {
    await make({ login: 'user', password: 'pw' }).authenticate();
    const [req] = queries('stb.do_auth');
    expect(req.query).toMatchObject({ login: 'user', password: 'pw' });
    expect(req.headers.authorization).toBe('Bearer TESTTOKEN123');
    expect(portal.calls).toEqual(['stb.handshake', 'stb.do_auth', 'stb.get_profile']);
  });

  test('do_auth without a password sends an empty one, and its failure is ignored', async () => {
    portal.state.fail['stb.do_auth'] = 'http500';
    const c = make({ login: 'user', device_id: 'DEV1' });
    await c.authenticate();
    expect(queries('stb.do_auth')[0].query).toMatchObject({ login: 'user', password: '', device_id: 'DEV1', device_id2: 'DEV1' });
    expect(c.profile).toEqual({ id: 1, status: 0 });
  });

  test('configured device ids are sent in get_profile and metrics', async () => {
    await make({ device_id: 'DEV1', device_id2: 'DEV2' }).authenticate();
    const prof = queries('stb.get_profile')[0].query;
    expect(prof).toMatchObject({ device_id: 'DEV1', device_id2: 'DEV2' });
    expect(JSON.parse(prof.metrics).uid).toBe('DEV1');
  });

  test('only device_id2 configured: device_id is sent empty', async () => {
    await make({ device_id2: 'ONLY2' }).authenticate();
    const prof = queries('stb.get_profile')[0].query;
    expect(prof).toMatchObject({ device_id: '', device_id2: 'ONLY2' });
    expect(JSON.parse(prof.metrics)).not.toHaveProperty('uid');
  });

  test('do_auth without device ids sends none', async () => {
    await make({ login: 'user', password: 'pw' }).authenticate();
    const q = queries('stb.do_auth')[0].query;
    expect(q).toMatchObject({ login: 'user', password: 'pw' });
    expect(q).not.toHaveProperty('device_id');
    expect(q).not.toHaveProperty('device_id2');
  });

  test('no do_auth without a login', async () => {
    await make({ password: 'pw' }).authenticate();
    expect(portal.calls).not.toContain('stb.do_auth');
  });

  test.each([
    [{ status: 2, msg: 'Device not registered' }, 'Device not registered'],
    [{ status: '1' }, 'Portal rejected this device (status 1)'],
    [{ id: 5, blocked: '1' }, 'This MAC is blocked by the portal'],
    [{ id: 5, blocked: 1 }, 'This MAC is blocked by the portal'],
  ])('profile %j is rejected', async (profile, message) => {
    portal.state.profile = profile;
    const c = make();
    const err = await rejection(c.authenticate());
    expect(err).toBeInstanceOf(StalkerError);
    expect(err.statusCode).toBe(502);
    expect(err.message).toBe(message);
    expect(c.profile).toBeNull();
  });

  test.each([[{ status: 1, id: 7 }], [{ status: '0' }], [{ id: 3 }], [{ id: 3, blocked: '0' }], [null]])('profile %j is accepted', async (profile) => {
    portal.state.profile = profile;
    const c = make();
    await c.authenticate();
    expect(c.profile).toEqual(profile);
  });

  test('keeps the most telling handshake error across candidates', async () => {
    // candidates: /stalker_portal/portal.php (404), /stalker_portal/server/load.php (403), /portal.php (404)
    portal.state.fail['stb.handshake'] = 'http403';
    const err = await rejection(make().authenticate());
    expect(err).toBeInstanceOf(StalkerError);
    expect(err.message).toBe(
      'Could not connect to portal (Portal refused this device (HTTP 403) — check the MAC address is registered with your provider)',
    );
  });

  test('reports a 404 when nothing better is found', async () => {
    const tried: string[] = [];
    stubFetch((_q, u) => {
      tried.push(u.origin + u.pathname);
      return new Response('not found', { status: 404 });
    });
    const c = new StalkerClient({ url: 'http://h/nothing/here/', mac: MOCK_MAC });
    const err = await rejection(c.authenticate());
    expect(err.message).toBe('Could not connect to portal (Portal responded HTTP 404)');
    expect(tried).toEqual(apiCandidates('http://h/nothing/here/'));
    expect(c.apiUrl).toBeNull();
  });

  test('unparseable handshake responses are reported', async () => {
    portal.state.fail['stb.handshake'] = 'badjson';
    expect((await rejection(make().authenticate())).message).toBe(
      'Could not connect to portal (Unexpected portal response: <html>not json</html>)',
    );
    portal.state.fail['stb.handshake'] = 'empty';
    expect((await rejection(make().authenticate())).message).toBe('Could not connect to portal (Unexpected portal response: (empty))');
  });

  test('an unreachable portal is reported with the network error code', async () => {
    const dead = await startMockPortal();
    await dead.close();
    const err = await rejection(new StalkerClient({ url: dead.url, mac: MOCK_MAC }).authenticate());
    expect(err.message).toBe('Could not connect to portal (Portal unreachable: ECONNREFUSED)');
  });

  test('a dropped connection is "unreachable"', async () => {
    const c = make();
    await c.authenticate();
    portal.state.fail['itv.get_genres'] = 'destroy';
    expect((await rejection(c.liveGenres())).message).toMatch(/^Portal unreachable: \S+/);
  });

  test('fetch errors without a code use the message, else the raw value', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('boom'));
    expect((await rejection(make().authenticate())).message).toBe('Could not connect to portal (Portal unreachable: boom)');
    vi.spyOn(globalThis, 'fetch').mockRejectedValue('weird');
    expect((await rejection(make().authenticate())).message).toBe('Could not connect to portal (Portal unreachable: weird)');
  });

  test('non-Error failures fall back to "no response"', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({ status: 200, ok: true, headers: new Headers(), text: () => Promise.reject('nope') } as unknown as Response);
    expect((await rejection(make().authenticate())).message).toBe('Could not connect to portal (no response)');
  });

  test('a handshake without a token fails', async () => {
    stubFetch(() => ({ js: { random: 'r' } }));
    const c = make();
    expect((await rejection(c.authenticate())).message).toBe('Could not connect to portal (Handshake returned no token)');
    expect(c.token).toBeNull();
  });

  test('a handshake without "random" stores an empty one', async () => {
    const seen: URLSearchParams[] = [];
    stubFetch((q) => {
      seen.push(q);
      return q.get('action') === 'handshake' ? { js: { token: 42 } } : { js: { id: 1 } };
    });
    const c = make({ api_url: 'http://stub/portal.php' });
    await c.authenticate();
    expect(c.token).toBe('42');
    expect(c.random).toBe('');
    expect(JSON.parse(seen[1].get('metrics')!).random).toBe('');
  });
});

// ---------------------------------------------------------------------------------------------
describe('call()', () => {
  async function authed() {
    const c = make();
    await c.authenticate();
    portal.calls.length = 0;
    return c;
  }

  test('authenticates first when there is a token but no api url', async () => {
    const c = make();
    c.token = 'stale';
    expect(await c.liveGenres()).toHaveLength(3);
    expect(portal.calls).toEqual(['stb.handshake', 'stb.get_profile', 'itv.get_genres']);
  });

  test('re-authenticates once on an expired token', async () => {
    const c = await authed();
    portal.state.authFailNext = 1;
    expect(await c.liveGenres()).toHaveLength(3);
    expect(portal.calls).toEqual(['itv.get_genres', 'stb.handshake', 'stb.get_profile', 'itv.get_genres']);
  });

  test('re-authenticates on HTTP 401 too, then gives up', async () => {
    const c = await authed();
    portal.state.fail['itv.get_genres'] = 'http401';
    const err = await rejection(c.liveGenres());
    expect(err).toBeInstanceOf(StalkerError);
    expect(err.message).toBe('Portal authorization failed — check MAC / serial');
    expect(portal.calls).toEqual(['itv.get_genres', 'stb.handshake', 'stb.get_profile', 'itv.get_genres']);
  });

  test('persistent "Authorization failed." bodies give up after one retry', async () => {
    const c = await authed();
    portal.state.fail['itv.get_genres'] = 'authfail';
    expect((await rejection(c.liveGenres())).message).toBe('Portal authorization failed — check MAC / serial');
  });

  test('non-auth errors on the retry are rethrown as-is', async () => {
    const c = await authed();
    portal.state.authFailNext = 1;
    portal.state.responses['stb.get_profile'] = () => {
      portal.state.fail['itv.get_genres'] = 'http500';
      return { id: 1 };
    };
    expect((await rejection(c.liveGenres())).message).toBe('Portal responded HTTP 500');
  });

  test('re-auth failures propagate', async () => {
    const c = await authed();
    portal.state.authFailNext = 1;
    portal.state.profile = { status: 1, msg: 'Expired' };
    expect((await rejection(c.liveGenres())).message).toBe('Expired');
  });

  test.each([
    ['http500', 'Portal responded HTTP 500'],
    ['http403', 'Portal refused this device (HTTP 403) — check the MAC address is registered with your provider'],
    ['badjson', 'Unexpected portal response: <html>not json</html>'],
    ['empty', 'Unexpected portal response: (empty)'],
  ] as const)('%s responses become StalkerErrors', async (mode, message) => {
    const c = await authed();
    portal.state.fail['itv.get_genres'] = mode;
    const err = await rejection(c.liveGenres());
    expect(err).toBeInstanceOf(StalkerError);
    expect(err.message).toBe(message);
    expect(portal.calls).toEqual(['itv.get_genres']);
  });

  test('a JSON body without "js" yields undefined', async () => {
    stubFetch((q) => (q.get('action') === 'handshake' ? { js: { token: 't' } } : q.get('action') === 'get_profile' ? { js: {} } : null));
    const c = make({ api_url: 'http://stub/portal.php' });
    expect(await c.call({ type: 'x', action: 'y' })).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------
describe('paged()', () => {
  const pageReqs = () => queries('x.list').map((r) => r.query.p);

  test('fetches all pages with bounded concurrency and reports each page', async () => {
    portal.state.perPage = 4;
    const pages: unknown[][] = [];
    // snapshot: the first page's array is the accumulator that later pages are appended to
    const onPage = vi.fn((items: any[], ...rest: number[]) => pages.push([items.map((m) => m.id), ...rest]));
    const c = make();
    const items = await c.vodList('vod', '10', onPage);
    expect(items.map((m) => m.id)).toEqual(portal.state.movies.map((m) => m.id));
    expect(onPage).toHaveBeenCalledTimes(8);
    expect(pages[0]).toEqual([['5000', '5001', '5002', '5003'], 1, 4, 30]);
    expect(pages.find((call) => call[1] === 8)).toEqual([['5028', '5029'], 8, 4, 30]);
    const reqs = queries('vod.get_ordered_list');
    expect(reqs.map((r) => r.query.p).sort((a, b) => Number(a) - Number(b))).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
    expect(reqs[0].query).toMatchObject({ category: '10', genre: '*', sortby: 'added', fav: '0', hd: '0' });
  });

  test('single page: no extra requests', async () => {
    portal.state.perPage = 50;
    const c = make();
    expect(await c.paged({ type: 'vod', action: 'get_ordered_list' })).toHaveLength(30);
    expect(queries('vod.get_ordered_list').map((r) => r.query.p)).toEqual(['1']);
  });

  test('pages that fail or have no data are skipped', async () => {
    portal.state.responses['x.list'] = (q: Record<string, string>) => {
      if (q.p === '1') return { total_items: 8, max_page_items: 2, data: ['a', 'b'] };
      if (q.p === '2') return { data: 'nope' };
      if (q.p === '3') return { data: ['e', 'f'] };
      portal.state.fail['x.list'] = 'http500';
      return { data: ['g', 'h'] };
    };
    const c = make();
    // concurrency 1 keeps the order deterministic: p4 sets the failure, so nothing more after it
    const items = await c.paged({ type: 'x', action: 'list' }, { concurrency: 1 });
    expect(items).toEqual(['a', 'b', 'e', 'f', 'g', 'h']);
    expect(pageReqs()).toEqual(['1', '2', '3', '4']);

    portal.state.responses['x.list'] = (q: Record<string, string>) => {
      if (q.p === '1') portal.state.fail['x.list'] = 'http500';
      return { total_items: 6, max_page_items: 2, data: ['a', 'b'] };
    };
    delete portal.state.fail['x.list'];
    expect(await c.paged({ type: 'x', action: 'list' })).toEqual(['a', 'b']);
  });

  test('maxPages caps the number of pages', async () => {
    portal.state.responses['x.list'] = (q: Record<string, string>) => ({ total_items: 100, max_page_items: 1, data: [q.p] });
    expect(await make().paged({ type: 'x', action: 'list' }, { maxPages: 3 })).toEqual(['1', '2', '3']);
  });

  test('concurrency 0 returns only the first page', async () => {
    portal.state.responses['x.list'] = { total_items: 10, max_page_items: 2, data: ['a', 'b'] };
    expect(await make().paged({ type: 'x', action: 'list' }, { concurrency: 0 })).toEqual(['a', 'b']);
    expect(pageReqs()).toEqual(['1']);
  });

  test.each([
    ['null response', null, []],
    ['no data array', { total_items: 5 }, []],
    ['missing totals use the data length', { data: [1, 2, 3] }, [1, 2, 3]],
    ['non-numeric total', { total_items: 'abc', max_page_items: 1, data: [1] }, [1]],
    ['zero per-page with empty data', { total_items: 5, max_page_items: 0, data: [] }, []],
  ])('first page edge case: %s', async (_name, response, expected) => {
    portal.state.responses['x.list'] = response;
    expect(await make().paged({ type: 'x', action: 'list' })).toEqual(expected);
    expect(pageReqs()).toEqual(['1']);
  });

  test('a zero max_page_items falls back to the first page size', async () => {
    portal.state.responses['x.list'] = (q: Record<string, string>) => ({ total_items: 4, max_page_items: '0', data: q.p === '1' ? ['a', 'b'] : ['c', 'd'] });
    expect(await make().paged({ type: 'x', action: 'list' })).toEqual(['a', 'b', 'c', 'd']);
    expect(pageReqs()).toEqual(['1', '2']);
  });
});

// ---------------------------------------------------------------------------------------------
describe('API wrappers', () => {
  test('accountInfo returns the info or null on failure', async () => {
    const c = make();
    expect(await c.accountInfo()).toEqual({ phone: '2027-01-31' });
    portal.state.fail['account_info.get_main_info'] = 'http500';
    expect(await c.accountInfo()).toBeNull();
  });

  test('liveGenres / vodCategories return [] for non-arrays', async () => {
    const c = make();
    portal.state.responses['itv.get_genres'] = { nope: 1 };
    portal.state.responses['vod.get_categories'] = null;
    expect(await c.liveGenres()).toEqual([]);
    expect(await c.vodCategories('vod')).toEqual([]);
    delete portal.state.responses['vod.get_categories'];
    expect(await c.vodCategories('vod')).toEqual([
      { id: '*', title: 'All' },
      { id: '10', title: 'Action' },
    ]);
  });

  test('allChannels uses get_all_channels when it has data', async () => {
    const c = make();
    expect((await c.allChannels()).map((ch) => ch.id)).toEqual(['100', '101', '102', '103', '104', '105']);
    expect(portal.calls).not.toContain('itv.get_ordered_list');
  });

  test('allChannels falls back to paging when get_all_channels is empty', async () => {
    portal.state.responses['itv.get_all_channels'] = { data: [] };
    portal.state.perPage = 4;
    const c = make();
    expect((await c.allChannels()).map((ch) => ch.id)).toEqual(['100', '101', '102', '103', '104', '105']);
    expect(queries('itv.get_ordered_list')[0].query).toMatchObject({ genre: '*', fav: '0', sortby: 'number', hd: '0' });
  });

  test('allChannels falls back to paging when get_all_channels fails', async () => {
    portal.state.fail['itv.get_all_channels'] = 'http500';
    expect(await make().allChannels()).toHaveLength(6);
    expect(portal.calls).toContain('itv.get_ordered_list');
  });

  test('createLink returns the cleaned stream URL', async () => {
    const c = make();
    expect(await c.createLink('itv', 'ffmpeg http://localhost/ch/100')).toBe(`${portal.base}/live/hls/100.m3u8`);
    expect(queries('itv.create_link')[0].query).toMatchObject({
      cmd: 'ffmpeg http://localhost/ch/100',
      series: '',
      forced_storage: 'undefined',
      disable_ad: '0',
      download: '0',
      force_ch_link_check: '0',
    });
    expect(await c.createLink('vod', '/media/x.mpg', '3')).toBe(`${portal.base}/movie/${encodeURIComponent('/media/x.mpg')}_3.mp4`);
    portal.state.responses['tv_archive.create_link'] = null;
    expect(await c.createLink('tv_archive', 'x')).toBe('');
  });

  test('epgInfo accepts {data: {...}} or a bare map; anything else is {}', async () => {
    const c = make();
    const epg = await c.epgInfo(6);
    expect(Object.keys(epg).sort()).toEqual(['100', '101', '102']);
    expect(epg['100']).toHaveLength(4);
    expect(queries('itv.get_epg_info')[0].query.period).toBe('6');

    portal.state.responses['itv.get_epg_info'] = { '7': [{ id: 1 }] };
    expect(await c.epgInfo(1)).toEqual({ '7': [{ id: 1 }] });
    portal.state.responses['itv.get_epg_info'] = { data: [1, 2] };
    expect(await c.epgInfo(1)).toEqual({});
    portal.state.responses['itv.get_epg_info'] = null;
    expect(await c.epgInfo(1)).toEqual({});
  });

  test('shortEpg accepts an array or {data: []}', async () => {
    const c = make();
    const list = await c.shortEpg('100');
    expect(list.map((p) => p.name)).toEqual(['Short EPG now', 'Short EPG next']);
    expect(queries('itv.get_short_epg')[0].query).toMatchObject({ ch_id: '100', size: '10' });

    portal.state.responses['itv.get_short_epg'] = { data: [{ id: 'x' }] };
    expect(await c.shortEpg('100', 3)).toEqual([{ id: 'x' }]);
    expect(queries('itv.get_short_epg')[1].query.size).toBe('3');
    portal.state.responses['itv.get_short_epg'] = { data: 'none' };
    expect(await c.shortEpg('100')).toEqual([]);
    portal.state.responses['itv.get_short_epg'] = null;
    expect(await c.shortEpg('100')).toEqual([]);
  });

  test('vodSearch searches all categories and caps at 3 pages', async () => {
    const c = make();
    const found = await c.vodSearch('vod', 'movie 1');
    expect(found.map((m) => m.name)).toEqual(['Movie 1', ...Array.from({ length: 10 }, (_, i) => `Movie ${10 + i}`)]);
    expect(queries('vod.get_ordered_list')[0].query).toMatchObject({ category: '*', search: 'movie 1', sortby: 'added' });

    portal.state.perPage = 2;
    expect(await c.vodSearch('vod', 'movie')).toHaveLength(6);
    expect((await c.vodSearch('series', 'show')).map((s) => s.name)).toEqual(['Show One']);
  });

  test('seriesSeasons and seasonEpisodes', async () => {
    const c = make();
    expect((await c.seriesSeasons('series', '9001:9001')).map((s) => s.id)).toEqual(['9001:1', '9001:2']);
    expect(queries('series.get_ordered_list')[0].query).toMatchObject({ movie_id: '9001:9001', season_id: '0', episode_id: '0' });
    expect((await c.seasonEpisodes('series', '9001:9001', '9001:1')).map((e) => e.cmd)).toEqual(['ep1cmd', 'ep2cmd']);
    expect(queries('series.get_ordered_list')[1].query).toMatchObject({ movie_id: '9001:9001', season_id: '9001:1', episode_id: '0' });
  });

  test('watchdog pings get_events', async () => {
    expect(await make().watchdog()).toEqual({ data: {} });
    expect(queries('watchdog.get_events')[0].query).toMatchObject({ init: '0', cur_play_type: '1', event_active_id: '0' });
  });
});

describe('STB model', () => {
  const profiles = () => queries('stb.get_profile').map((r) => ({ stb: r.query.stb_type, metrics: JSON.parse(r.query.metrics).model, xua: r.headers['x-user-agent'] }));

  test('defaults to MAG250 everywhere the model appears', async () => {
    const c = make();
    await c.authenticate();
    expect(c.model).toBe('MAG250');
    expect(profiles()).toEqual([{ stb: 'MAG250', metrics: 'MAG250', xua: 'Model: MAG250; Link: WiFi' }]);
    expect(c.streamHeaders()['X-User-Agent']).toBe('Model: MAG250; Link: WiFi');
  });

  test('auto-detects the model on "Device conflict", with a fresh handshake per attempt, and reports it', async () => {
    portal.state.boundModel = 'MAG270';
    const onModel = vi.fn();
    const c = new StalkerClient({ url: portal.url, mac: MOCK_MAC }, undefined, onModel);
    expect(await c.liveGenres()).toEqual(portal.state.genres);
    expect(c.model).toBe('MAG270');
    expect(profiles().map((p) => p.stb)).toEqual(['MAG250', 'MAG270']);
    expect(profiles()[1]).toEqual({ stb: 'MAG270', metrics: 'MAG270', xua: 'Model: MAG270; Link: WiFi' });
    expect(portal.calls.filter((k) => k === 'stb.handshake')).toHaveLength(2);
    expect(onModel).toHaveBeenCalledExactlyOnceWith('MAG270');
    // later requests keep presenting the detected model
    expect(portal.requests.at(-1)!.headers['x-user-agent']).toBe('Model: MAG270; Link: WiFi');
  });

  test('a remembered detected model is tried first and not reported again', async () => {
    portal.state.boundModel = 'MAG424';
    const onModel = vi.fn();
    const c = new StalkerClient({ url: portal.url, mac: MOCK_MAC, detected_model: 'MAG424' }, undefined, onModel);
    await c.authenticate();
    expect(profiles().map((p) => p.stb)).toEqual(['MAG424']);
    expect(onModel).not.toHaveBeenCalled();
  });

  test('a stale detected model falls back to the list and the new one is reported', async () => {
    portal.state.boundModel = 'MAG254';
    const onModel = vi.fn();
    const c = new StalkerClient({ url: portal.url, mac: MOCK_MAC, detected_model: 'MAG424' }, undefined, onModel);
    await c.authenticate();
    expect(profiles().map((p) => p.stb)).toEqual(['MAG424', 'MAG250', 'MAG270', 'MAG254']);
    expect(onModel).toHaveBeenCalledExactlyOnceWith('MAG254');
  });

  test('a user-chosen model is used alone and never reported as detected', async () => {
    const onModel = vi.fn();
    const c = new StalkerClient({ url: portal.url, mac: MOCK_MAC, stb_model: 'MAG322' }, undefined, onModel);
    await c.authenticate();
    expect(profiles()).toEqual([{ stb: 'MAG322', metrics: 'MAG322', xua: 'Model: MAG322; Link: WiFi' }]);
    expect(onModel).not.toHaveBeenCalled();
  });

  test('a user-chosen model the portal rejects fails with a hint, without trying others', async () => {
    portal.state.boundModel = 'MAG270';
    const c = make({ stb_model: 'MAG250' });
    const err = await rejection(c.authenticate());
    expect(err.message).toBe(
      'Device conflict - device_id mismatch — the portal rejected STB model MAG250. Pick the model your other app or box uses under Advanced → STB model.',
    );
    expect(profiles()).toHaveLength(1);
  });

  test('when no model is accepted, every model is tried and listed in the error', async () => {
    portal.state.boundModel = 'MAG999';
    const err = await rejection(make().authenticate());
    expect(err.message).toContain(`rejected STB model ${STB_MODELS.join(', ')}.`);
    expect(profiles().map((p) => p.stb)).toEqual(STB_MODELS);
  });

  test('other rejections are not treated as a model problem', async () => {
    portal.state.profile = { status: 2, msg: 'Authentication request' };
    expect((await rejection(make().authenticate())).message).toBe('Authentication request');
    expect(profiles()).toHaveLength(1);
  });

  test('isDeviceConflict', () => {
    expect(isDeviceConflict({ status: 1, msg: 'Device conflict - device_id mismatch' })).toBe(true);
    expect(isDeviceConflict({ id: 5, msg: 'Device conflict' })).toBe(false);
    expect(isDeviceConflict({ status: 2 })).toBe(false);
    expect(isDeviceConflict(null)).toBe(false);
  });

  test('waits between model attempts', async () => {
    portal.state.boundModel = 'MAG270';
    authTiming.modelRetryMs = 30;
    try {
      const t = Date.now();
      await make().authenticate();
      expect(Date.now() - t).toBeGreaterThanOrEqual(25);
    } finally {
      authTiming.modelRetryMs = 0;
    }
  });
});

describe('rate limiting (HTTP 429)', () => {
  test('backs off once and retries', async () => {
    portal.state.rateLimitNext = 1;
    const c = make();
    expect(await c.liveGenres()).toEqual(portal.state.genres);
    expect(portal.calls.filter((k) => k === 'stb.handshake')).toHaveLength(2);
  });

  test('a second 429 in a row fails with a clear message', async () => {
    portal.state.rateLimitNext = 2;
    expect((await rejection(make().authenticate())).message).toBe(
      'Could not connect to portal (Portal is rate-limiting requests (HTTP 429) — wait a minute and try again)',
    );
  });

  test('honours Retry-After (seconds), capped at 30s', async () => {
    const waits: number[] = [];
    const real = globalThis.setTimeout;
    // Only our own sleep() (no extra args) is shortened. undici's fetch timers pass an argument
    // (a WeakRef) and must keep it and their real delay, or they fire with `undefined` and crash.
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      waits.push(ms ?? 0);
      return args.length ? real(fn, ms, ...args) : real(fn, 0);
    }) as typeof setTimeout);
    portal.state.rateLimitRetryAfter = '2';
    portal.state.rateLimitNext = 1;
    await make().authenticate();
    portal.state.rateLimitRetryAfter = '120';
    portal.state.rateLimitNext = 1;
    await make().authenticate();
    expect(waits).toContain(2000);
    expect(waits).toContain(30_000);
  });
});

test('vodFiles returns [] when the portal answers without a list', async () => {
  portal.state.responses['vod.get_ordered_list'] = { total_items: 0 };
  expect(await make().vodFiles('m1')).toEqual([]);
});
