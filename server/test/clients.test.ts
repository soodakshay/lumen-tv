import { afterAll, afterEach, expect, test, vi } from 'vitest';
import { dropClient, getClient, touchClient, watchdogTick } from '../src/clients.ts';
import { getPortal, sql } from '../src/db.ts';
import { HttpError } from '../src/http.ts';
import { StalkerClient } from '../src/stalker.ts';
import { MOCK_MAC, startMockPortal } from './helpers/mockPortal.ts';

const portal = await startMockPortal();
afterAll(() => portal.close());

const ids: number[] = [];
function addPortal(apiUrl: string | null = null) {
  const id = Number(
    sql.run('INSERT INTO portals (name, url, mac, api_url) VALUES (?, ?, ?, ?)', ['Test', portal.url, MOCK_MAC, apiUrl]).lastInsertRowid,
  );
  ids.push(id);
  return id;
}

afterEach(() => {
  for (const id of ids.splice(0)) dropClient(id);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test('getClient throws 404 for an unknown portal', () => {
  expect(() => getClient(987_654)).toThrow(HttpError);
  try {
    getClient(987_654);
  } catch (err) {
    expect((err as HttpError).statusCode).toBe(404);
    expect((err as HttpError).message).toBe('Portal not found');
  }
});

test('getClient caches one client per portal and persists the discovered api_url', async () => {
  const id = addPortal();
  const c = getClient(id);
  expect(c).toBeInstanceOf(StalkerClient);
  expect(getClient(id)).toBe(c);
  expect(c.apiUrl).toBeNull();

  await c.liveGenres();
  const api = `${portal.base}/stalker_portal/server/load.php`;
  expect(c.apiUrl).toBe(api);
  expect(getPortal(id)!.api_url).toBe(api);

  dropClient(id);
  const fresh = getClient(id);
  expect(fresh).not.toBe(c);
  expect(fresh.apiUrl).toBe(api);
});

test('touchClient bumps lastUsed of a cached client; unknown ids are ignored', () => {
  const id = addPortal();
  const c = getClient(id);
  c.lastUsed = 0;
  touchClient(id);
  expect(c.lastUsed).toBeGreaterThan(Date.now() - 1000);
  expect(() => touchClient(123_456)).not.toThrow();
});

test('watchdogTick skips clients without a token or idle for over 10 minutes', () => {
  const noToken = getClient(addPortal());
  noToken.token = null;
  noToken.lastUsed = Date.now();
  const idle = getClient(addPortal());
  idle.token = 'tok';
  idle.lastUsed = Date.now() - 10 * 60_000 - 1000;
  const s1 = vi.spyOn(noToken, 'watchdog');
  const s2 = vi.spyOn(idle, 'watchdog');
  watchdogTick();
  expect(s1).not.toHaveBeenCalled();
  expect(s2).not.toHaveBeenCalled();
});

test('watchdogTick pings active clients without counting it as usage', async () => {
  const c = getClient(addPortal());
  await c.liveGenres();
  const last = Date.now() - 60_000;
  c.lastUsed = last;
  const before = portal.calls.filter((k) => k === 'watchdog.get_events').length;
  const spy = vi.spyOn(c, 'watchdog');
  watchdogTick();
  expect(spy).toHaveBeenCalledTimes(1);
  await spy.mock.results[0].value;
  await vi.waitFor(() => expect(c.lastUsed).toBe(last));
  expect(portal.calls.filter((k) => k === 'watchdog.get_events').length).toBe(before + 1);
});

test('watchdogTick swallows ping failures and still restores lastUsed', async () => {
  const c = getClient(addPortal());
  c.token = 'tok';
  const last = Date.now() - 5000;
  c.lastUsed = last;
  const spy = vi.spyOn(c, 'watchdog').mockImplementation(() => {
    c.lastUsed = Date.now();
    return Promise.reject(new Error('portal down'));
  });
  watchdogTick();
  expect(spy).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => expect(c.lastUsed).toBe(last));
});

test('the module schedules watchdogTick every two minutes', async () => {
  vi.useFakeTimers();
  vi.resetModules();
  const fresh = await import('../src/clients.ts');
  const c = fresh.getClient(addPortal());
  c.token = 'tok';
  const spy = vi.spyOn(c, 'watchdog').mockResolvedValue(null);
  c.lastUsed = Date.now();
  vi.advanceTimersByTime(119_999);
  expect(spy).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(spy).toHaveBeenCalledTimes(1);
  fresh.dropClient(ids[ids.length - 1]);
});
