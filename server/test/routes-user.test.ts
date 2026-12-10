import { afterAll, describe, expect, test } from 'vitest';
import { buildApp } from '../src/app.ts';
import { sql } from '../src/db.ts';
import { nowSec } from '../src/http.ts';
import { addPortal } from './helpers/feat-util.ts';
import { startMockPortal } from './helpers/mockPortal.ts';

const portal = await startMockPortal();
const app = await buildApp({ logger: false });
afterAll(async () => {
  await app.close();
  await portal.close();
});

const inject = (method: 'GET' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, ...(payload === undefined ? {} : { payload: payload as any }) });

describe('favorites', () => {
  test('add, update, list (all / by kind, in order) and remove', async () => {
    const pid = addPortal(portal);
    const base = `/api/p/${pid}/favorites`;
    expect((await inject('PUT', base, { kind: 'live', itemId: 100, title: 'Ch 1', poster: 'p.png', data: { n: 1 } })).json()).toEqual({ ok: true });
    await inject('PUT', base, { kind: 'live', itemId: '101' });
    await inject('PUT', base, { kind: 'vod', itemId: 'm1', title: 'Movie' });
    // Re-adding updates metadata but keeps the original sort position.
    await inject('PUT', base, { kind: 'live', itemId: '100', title: 'Ch 1 HD' });

    expect(sql.all('SELECT kind, item_id, sort FROM favorites WHERE portal_id = ? ORDER BY kind, sort', [pid])).toEqual([
      { kind: 'live', item_id: '100', sort: 1 },
      { kind: 'live', item_id: '101', sort: 2 },
      { kind: 'vod', item_id: 'm1', sort: 1 },
    ]);

    const live = (await inject('GET', `${base}?kind=live`)).json();
    expect(live).toEqual([
      { kind: 'live', id: '100', name: 'Ch 1 HD', poster: null, data: null },
      { kind: 'live', id: '101', name: null, poster: null, data: null },
    ]);
    const all = (await inject('GET', base)).json();
    expect(all.map((f: any) => `${f.kind}:${f.id}`).sort()).toEqual(['live:100', 'live:101', 'vod:m1']);

    expect((await inject('DELETE', `${base}/live/100`)).json()).toEqual({ ok: true });
    expect((await inject('GET', `${base}?kind=live`)).json().map((f: any) => f.id)).toEqual(['101']);
  });

  test('data objects are stored as JSON', async () => {
    const pid = addPortal(portal);
    await inject('PUT', `/api/p/${pid}/favorites`, { kind: 'series', itemId: 's', data: { a: [1] } });
    expect((await inject('GET', `/api/p/${pid}/favorites?kind=series`)).json()[0].data).toBe('{"a":[1]}');
  });

  test('validation', async () => {
    const pid = addPortal(portal);
    for (const body of [{ kind: 'episode', itemId: '1' }, { kind: 'live' }, { kind: 'live', itemId: '' }, null]) {
      const res = await inject('PUT', `/api/p/${pid}/favorites`, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json()).toEqual({ error: 'kind and itemId are required' });
    }
    const badPid = await inject('GET', '/api/p/zero/favorites');
    expect(badPid.statusCode).toBe(400);
    expect(badPid.json()).toEqual({ error: 'Invalid portal' });
  });
});

describe('history', () => {
  test('upsert, list by kind/prefix (LIKE-escaped), delete', async () => {
    const pid = addPortal(portal);
    const base = `/api/p/${pid}/history`;
    const t0 = nowSec();
    expect(
      (await inject('PUT', base, { kind: 'episode', itemId: 'show:1:1', title: 'E1', poster: 'p', data: { s: 1 }, position: '12.5', duration: 100 })).json(),
    ).toEqual({ ok: true });
    await inject('PUT', base, { kind: 'episode', itemId: 'show:1:2' });
    await inject('PUT', base, { kind: 'episode', itemId: 'show_x:1:1' });
    await inject('PUT', base, { kind: 'episode', itemId: 'shows:1:1' });
    await inject('PUT', base, { kind: 'episode', itemId: '50%:1:1' });
    await inject('PUT', base, { kind: 'vod', itemId: 'm1', position: 'abc' });
    sql.run("UPDATE history SET watched_at = watched_at - 100 WHERE portal_id = ? AND item_id = 'show:1:1'", [pid]);

    const eps = (await inject('GET', `${base}?kind=episode`)).json();
    expect(eps).toHaveLength(5);
    expect(eps.at(-1)).toMatchObject({ kind: 'episode', id: 'show:1:1', name: 'E1', poster: 'p', data: '{"s":1}', position: 12.5, duration: 100 });
    expect(eps.at(-1).watched_at).toBeGreaterThanOrEqual(t0 - 100);

    const prefixed = (await inject('GET', `${base}?kind=episode&prefix=show:`)).json();
    expect(prefixed.map((h: any) => h.id)).toEqual(['show:1:2', 'show:1:1']);
    // `_` and `%` in the prefix are literal, not wildcards.
    expect((await inject('GET', `${base}?kind=episode&prefix=show_`)).json().map((h: any) => h.id)).toEqual(['show_x:1:1']);
    expect((await inject('GET', `${base}?kind=episode&prefix=50%25`)).json().map((h: any) => h.id)).toEqual(['50%:1:1']);

    const vod = (await inject('GET', `${base}?kind=vod`)).json();
    expect(vod).toEqual([{ kind: 'vod', id: 'm1', name: null, poster: null, data: null, position: 0, duration: 0, watched_at: expect.any(Number) }]);

    // Upsert replaces progress.
    await inject('PUT', base, { kind: 'vod', itemId: 'm1', position: 50, duration: 90 });
    expect((await inject('GET', `${base}?kind=vod`)).json()[0]).toMatchObject({ position: 50, duration: 90 });

    expect((await inject('DELETE', `${base}/episode/show:1:1`)).json()).toEqual({ ok: true });
    expect((await inject('GET', `${base}?kind=episode&prefix=show:`)).json().map((h: any) => h.id)).toEqual(['show:1:2']);
  });

  test('validation', async () => {
    const pid = addPortal(portal);
    for (const q of ['', '?kind=series']) {
      const res = await inject('GET', `/api/p/${pid}/history${q}`);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'Invalid kind' });
    }
    for (const body of [{ kind: 'series', itemId: '1' }, { kind: 'vod' }, null]) {
      const res = await inject('PUT', `/api/p/${pid}/history`, body);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'kind and itemId are required' });
    }
  });
});

describe('clearing history', () => {
  test('removes every entry of one kind for one portal only', async () => {
    const pid = addPortal(portal);
    const other = addPortal(portal);
    const base = `/api/p/${pid}/history`;
    await inject('PUT', base, { kind: 'vod', itemId: 'm1', position: 10, duration: 100 });
    await inject('PUT', base, { kind: 'vod', itemId: 'm2', position: 20, duration: 100 });
    await inject('PUT', base, { kind: 'episode', itemId: 's1:1:1', position: 5, duration: 100 });
    await inject('PUT', `/api/p/${other}/history`, { kind: 'vod', itemId: 'm1' });

    expect((await inject('DELETE', `${base}?kind=vod`)).json()).toEqual({ ok: true, removed: 2 });
    expect((await inject('GET', `${base}?kind=vod`)).json()).toEqual([]);
    expect((await inject('GET', `${base}?kind=episode`)).json()).toHaveLength(1);
    expect((await inject('GET', `/api/p/${other}/history?kind=vod`)).json()).toHaveLength(1);
  });

  test('needs a valid kind', async () => {
    const pid = addPortal(portal);
    for (const q of ['', '?kind=nope']) {
      const res = await inject('DELETE', `/api/p/${pid}/history${q}`);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'Invalid kind' });
    }
  });
});

describe('categories', () => {
  test('hide and show a group', async () => {
    const pid = addPortal(portal);
    sql.run("INSERT INTO categories (portal_id, kind, id, title) VALUES (?, 'live', '1', 'News')", [pid]);
    const hidden = () => sql.get("SELECT hidden FROM categories WHERE portal_id = ? AND kind = 'live' AND id = '1'", [pid]).hidden;
    expect((await inject('PUT', `/api/p/${pid}/categories/live/1`, { hidden: true })).json()).toEqual({ ok: true });
    expect(hidden()).toBe(1);
    await inject('PUT', `/api/p/${pid}/categories/live/1`, { hidden: false });
    expect(hidden()).toBe(0);
    await inject('PUT', `/api/p/${pid}/categories/live/1`, { hidden: 1 });
    expect(hidden()).toBe(1);
  });
});
