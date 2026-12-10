import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { getClient } from '../src/clients.ts';
import { sql } from '../src/db.ts';
import { StalkerClient } from '../src/stalker.ts';
import { getSyncState } from '../src/sync.ts';
import { addPortal, waitSyncIdle } from './helpers/feat-util.ts';
import { defaultState, MOCK_MAC, startMockPortal } from './helpers/mockPortal.ts';

const portal = await startMockPortal();
const app = await buildApp({ logger: false });
afterAll(async () => {
  await app.close();
  await portal.close();
});
beforeEach(() => {
  Object.assign(portal.state, defaultState(portal.base));
  vi.restoreAllMocks();
});

const inject = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, ...(payload === undefined ? {} : { payload: payload as any }) });
const apiUrl = `${portal.base}/stalker_portal/server/load.php`;

async function createPortal(body: Record<string, unknown> = {}) {
  const res = await inject('POST', '/api/portals', { url: portal.url, mac: MOCK_MAC, ...body });
  expect(res.statusCode).toBe(200);
  const p = res.json();
  await waitSyncIdle(p.id);
  return p;
}

describe('status & settings', () => {
  test('GET /api/status reports ffmpeg and settings', async () => {
    const res = await inject('GET', '/api/status');
    expect(res.json()).toEqual({ ffmpeg: true, settings: {} });
  });

  test('PUT /api/settings validates and rounds epgHours', async () => {
    expect((await inject('PUT', '/api/settings')).json()).toEqual({});
    expect((await inject('PUT', '/api/settings', { other: 1 })).json()).toEqual({});
    for (const bad of ['x', 2, 169, null]) {
      const res = await inject('PUT', '/api/settings', { epgHours: bad });
      expect(res.statusCode, String(bad)).toBe(400);
      expect(res.json()).toEqual({ error: 'epgHours must be between 3 and 168' });
    }
    const ok = await inject('PUT', '/api/settings', { epgHours: '47.6' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ epgHours: 48 });
    expect((await inject('GET', '/api/status')).json().settings).toEqual({ epgHours: 48 });
  });
});

describe('POST /api/portals/test', () => {
  test('checks credentials without saving', async () => {
    const before = sql.get('SELECT COUNT(*) AS n FROM portals').n;
    const res = await inject('POST', '/api/portals/test', { url: portal.url, mac: '00-1a-79-aa-bb-cc' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toEqual({ ok: true, apiUrl, serial: expect.stringMatching(/^[0-9A-F]{13}$/), model: 'MAG250', expiry: '2027-01-31', liveGroups: 3 });
    expect(sql.get('SELECT COUNT(*) AS n FROM portals').n).toBe(before);
  });

  test('uses custom serial, end_date expiry, and tolerates genre/account failures', async () => {
    portal.state.accountInfo = { end_date: '2030-01-01' };
    const a = await inject('POST', '/api/portals/test', { url: portal.url, mac: MOCK_MAC, serial: ' MYSERIAL ' });
    expect(a.json()).toMatchObject({ serial: 'MYSERIAL', expiry: '2030-01-01' });

    portal.state.fail['itv.get_genres'] = 'http500';
    portal.state.fail['account_info.get_main_info'] = 'http500';
    const b = await inject('POST', '/api/portals/test', { url: portal.url, mac: MOCK_MAC });
    expect(b.json()).toMatchObject({ ok: true, expiry: null, liveGroups: 0 });

    portal.state.fail = {};
    portal.state.accountInfo = {};
    expect((await inject('POST', '/api/portals/test', { url: portal.url, mac: MOCK_MAC })).json().expiry).toBeNull();
  });

  test('a missing JSON body is a 400, not a crash (test, create, update)', async () => {
    for (const [method, url] of [
      ['POST', '/api/portals/test'],
      ['POST', '/api/portals'],
    ] as const) {
      const res = await app.inject({ method, url });
      expect(res.statusCode, url).toBe(400);
      expect(res.json()).toEqual({ error: 'Portal URL is required' });
    }
    const id = Number(sql.run("INSERT INTO portals (name, url, mac) VALUES ('x', 'http://x/c/', '00:1A:79:00:00:09')").lastInsertRowid);
    const res = await app.inject({ method: 'PUT', url: `/api/portals/${id}` });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'Portal URL is required' });
  });

  test('input and portal errors', async () => {
    const noUrl = await inject('POST', '/api/portals/test', {});
    expect(noUrl.statusCode).toBe(400);
    expect(noUrl.json()).toEqual({ error: 'Portal URL is required' });
    const badMac = await inject('POST', '/api/portals/test', { url: portal.url, mac: '12:34' });
    expect(badMac.statusCode).toBe(400);
    expect(badMac.json().error).toMatch(/12 hex digits/);
    const noMac = await inject('POST', '/api/portals/test', { url: portal.url });
    expect(noMac.statusCode).toBe(400);

    portal.state.fail['stb.get_profile'] = 'http403';
    const refused = await inject('POST', '/api/portals/test', { url: portal.url, mac: MOCK_MAC });
    expect(refused.statusCode).toBe(502);
    expect(refused.json().error).toMatch(/HTTP 403/);
  });
});

describe('portal CRUD', () => {
  test('STB model: stored uppercase, validated, detected model saved by the client and reset when the device changes', async () => {
    portal.state.boundModel = 'MAG270';
    const tested = await inject('POST', '/api/portals/test', { url: portal.url, mac: MOCK_MAC });
    expect(tested.json()).toMatchObject({ ok: true, model: 'MAG270' });

    // Auto (no stb_model) + the model the test found.
    const p = await createPortal({ detected_model: 'mag270' });
    expect(p).toMatchObject({ stb_model: null, detected_model: 'MAG270' });
    const row = () => sql.get('SELECT stb_model, detected_model FROM portals WHERE id = ?', [p.id]);

    // Editing without a new test result keeps the detected model...
    await inject('PUT', `/api/portals/${p.id}`, { url: portal.url, mac: MOCK_MAC, name: 'x' });
    expect(row()).toEqual({ stb_model: null, detected_model: 'MAG270' });
    // ...a chosen model is stored...
    await inject('PUT', `/api/portals/${p.id}`, { url: portal.url, mac: MOCK_MAC, stb_model: ' mag424 ' });
    expect(row()).toEqual({ stb_model: 'MAG424', detected_model: 'MAG270' });
    // ...and a device change forgets the detected one.
    await inject('PUT', `/api/portals/${p.id}`, { url: portal.url, mac: '00:1A:79:00:00:02' });
    expect(row()).toEqual({ stb_model: null, detected_model: null });

    const bad = await inject('POST', '/api/portals', { url: portal.url, mac: MOCK_MAC, stb_model: 'MAG 250; x' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({ error: 'Invalid STB model' });
  });

  test('the shared client saves an auto-detected model on the portal', async () => {
    const p = await createPortal();
    portal.state.boundModel = 'MAG254';
    sql.run('UPDATE portals SET detected_model = NULL WHERE id = ?', [p.id]);
    await inject('PUT', `/api/portals/${p.id}`, { url: portal.url, mac: MOCK_MAC }); // drops the cached client
    await getClient(p.id).authenticate();
    expect(sql.get('SELECT detected_model FROM portals WHERE id = ?', [p.id])).toEqual({ detected_model: 'MAG254' });
  });

  test('create stores cleaned fields, hides the password and starts a sync', async () => {
    const res = await inject('POST', '/api/portals', {
      url: `  ${portal.url}  `,
      mac: '001a79aabbcc',
      name: '   ',
      serial: '  SER  ',
      device_id: 42,
      login: 'user',
      password: 'secret',
      timezone: 'Europe/London',
    });
    expect(res.statusCode).toBe(200);
    const p = res.json();
    expect(p).toMatchObject({
      name: '127.0.0.1',
      url: portal.url,
      mac: MOCK_MAC,
      serial: 'SER',
      device_id: null,
      device_id2: null,
      signature: null,
      login: 'user',
      timezone: 'Europe/London',
      has_password: true,
      sync: { running: true, stage: 'Connecting' },
    });
    expect(p).not.toHaveProperty('password');
    expect(sql.get('SELECT password FROM portals WHERE id = ?', [p.id]).password).toBe('secret');
    await waitSyncIdle(p.id);
    expect(getSyncState(p.id).stage).toBe('done');

    const named = await createPortal({ name: ' My TV ' });
    expect(named.name).toBe('My TV');
    expect(named.has_password).toBe(false);
  });

  test('list and get', async () => {
    const p = await createPortal({ name: 'Listed' });
    const list = (await inject('GET', '/api/portals')).json();
    expect(list.map((x: any) => x.id)).toEqual(sql.all('SELECT id FROM portals ORDER BY id').map((r) => r.id));
    const listed = list.find((x: any) => x.id === p.id);
    expect(listed).toMatchObject({ name: 'Listed', api_url: apiUrl, has_password: false, sync: { running: false, stage: 'done' } });
    expect(listed).not.toHaveProperty('password');

    const one = await inject('GET', `/api/portals/${p.id}`);
    expect(one.json()).toMatchObject({ id: p.id, name: 'Listed', expiry: '2027-01-31' });
    const missing = await inject('GET', '/api/portals/99999');
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: 'Portal not found' });
    const invalid = await inject('GET', '/api/portals/abc');
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toEqual({ error: 'Invalid id' });
  });

  test('update: password handling, api_url reset on credential change, client dropped', async () => {
    const p = await createPortal({ password: 'pw1' });
    const row = () => sql.get('SELECT * FROM portals WHERE id = ?', [p.id]);
    expect(row().api_url).toBe(apiUrl);
    const client = getClient(p.id);

    // Password omitted → kept; same url/mac → api_url kept.
    const keep = await inject('PUT', `/api/portals/${p.id}`, { url: portal.url, mac: MOCK_MAC, name: 'Renamed' });
    expect(keep.json()).toMatchObject({ name: 'Renamed', has_password: true, api_url: apiUrl });
    expect(row().password).toBe('pw1');
    expect(getClient(p.id)).not.toBe(client);

    // New password.
    await inject('PUT', `/api/portals/${p.id}`, { url: portal.url, mac: MOCK_MAC, password: 'pw2' });
    expect(row().password).toBe('pw2');

    // Explicit blank password clears it.
    const cleared = await inject('PUT', `/api/portals/${p.id}`, { url: portal.url, mac: MOCK_MAC, password: '' });
    expect(cleared.json().has_password).toBe(false);
    expect(row().password).toBeNull();

    // Changing the MAC (or URL) forgets the discovered API endpoint.
    const moved = await inject('PUT', `/api/portals/${p.id}`, { url: portal.url, mac: '00:1A:79:00:00:01' });
    expect(moved.json()).toMatchObject({ mac: '00:1A:79:00:00:01', api_url: null, name: '127.0.0.1' });
    await inject('PUT', `/api/portals/${p.id}`, { url: portal.url, mac: MOCK_MAC });
    sql.run('UPDATE portals SET api_url = ? WHERE id = ?', ['x', p.id]);
    const newUrl = await inject('PUT', `/api/portals/${p.id}`, { url: `${portal.base}/c/`, mac: MOCK_MAC });
    expect(newUrl.json()).toMatchObject({ url: `${portal.base}/c/`, api_url: null });

    const missing = await inject('PUT', '/api/portals/99999', { url: portal.url, mac: MOCK_MAC });
    expect(missing.statusCode).toBe(404);
    const bad = await inject('PUT', `/api/portals/${p.id}`, { url: portal.url, mac: 'zz' });
    expect(bad.statusCode).toBe(400);
  });

  test('delete removes the portal and its data', async () => {
    const p = await createPortal();
    expect(sql.get('SELECT COUNT(*) AS n FROM channels WHERE portal_id = ?', [p.id]).n).toBe(6);
    const client = getClient(p.id);
    expect((await inject('DELETE', `/api/portals/${p.id}`)).json()).toEqual({ ok: true });
    expect(sql.get('SELECT * FROM portals WHERE id = ?', [p.id])).toBeUndefined();
    expect(sql.get('SELECT COUNT(*) AS n FROM channels WHERE portal_id = ?', [p.id]).n).toBe(0);
    expect(() => getClient(p.id)).toThrow('Portal not found');
    expect(client).toBeInstanceOf(StalkerClient);
    expect((await inject('DELETE', '/api/portals/0')).statusCode).toBe(400);
  });
});

describe('sync & account', () => {
  test('POST sync: 404, epgOnly, full, and default', async () => {
    expect((await inject('POST', '/api/portals/99999/sync')).statusCode).toBe(404);

    const id = addPortal(portal);
    const epg = await inject('POST', `/api/portals/${id}/sync`, { epgOnly: true });
    expect(epg.json()).toMatchObject({ running: false, stage: 'idle' });
    expect(sql.get('SELECT last_epg_at FROM portals WHERE id = ?', [id]).last_epg_at).toBeGreaterThan(0);
    expect(sql.get('SELECT COUNT(*) AS n FROM epg WHERE portal_id = ?', [id]).n).toBe(12);
    expect(sql.get('SELECT COUNT(*) AS n FROM channels WHERE portal_id = ?', [id]).n).toBe(0);

    const full = await inject('POST', `/api/portals/${id}/sync`, { full: 1 });
    expect(full.json()).toMatchObject({ running: true, stage: 'Connecting' });
    const again = await inject('POST', `/api/portals/${id}/sync`);
    expect(again.json()).toMatchObject({ running: true });
    await waitSyncIdle(id);
    expect(sql.get("SELECT COUNT(*) AS n FROM vod_items WHERE portal_id = ? AND kind = 'vod'", [id]).n).toBe(30);

    const plain = await inject('POST', `/api/portals/${id}/sync`);
    expect(plain.json()).toMatchObject({ running: true });
    const state = await inject('GET', `/api/portals/${id}/sync`);
    expect(state.json()).toMatchObject({ running: true });
    await waitSyncIdle(id);
    expect((await inject('GET', `/api/portals/${id}/sync`)).json()).toMatchObject({ running: false, stage: 'done', error: null });
    expect((await inject('GET', '/api/portals/x/sync')).statusCode).toBe(400);
  });

  test('epgOnly sync errors propagate', async () => {
    const id = addPortal(portal);
    portal.state.fail['itv.get_epg_info'] = 'http500';
    const res = await inject('POST', `/api/portals/${id}/sync`, { epgOnly: true });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'Portal responded HTTP 500' });
  });

  test('GET account returns account info or {}', async () => {
    const id = addPortal(portal);
    expect((await inject('GET', `/api/portals/${id}/account`)).json()).toEqual({ phone: '2027-01-31' });
    portal.state.fail['account_info.get_main_info'] = 'http500';
    expect((await inject('GET', `/api/portals/${id}/account`)).json()).toEqual({});
    expect((await inject('GET', '/api/portals/99999/account')).statusCode).toBe(404);
  });
});
