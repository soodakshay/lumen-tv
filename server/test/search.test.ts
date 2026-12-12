import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { db, migrate, sql } from '../src/db.ts';
import { searchHits, type Scope } from '../src/search.ts';
import { parseQuery, searchKey } from '../src/searchText.ts';
import { startSync, vodRow } from '../src/sync.ts';
import { addPortal, waitSyncIdle } from './helpers/feat-util.ts';
import { defaultState, startMockPortal } from './helpers/mockPortal.ts';

const portal = await startMockPortal();
const app = await buildApp({ logger: false });
afterAll(async () => {
  await app.close();
  await portal.close();
});
beforeEach(() => {
  Object.assign(portal.state, defaultState(portal.base));
  // The portal's own search finds nothing here: these tests are about the local search.
  portal.state.fail['vod.get_ordered_list'] = 'http500';
  portal.state.fail['series.get_ordered_list'] = 'http500';
});

const get = (url: string) => app.inject({ method: 'GET', url });
const search = async (pid: number, q: string) => (await get(`/api/p/${pid}/search?q=${encodeURIComponent(q)}`)).json();
const names = (items: { name: string }[]) => items.map((i) => i.name);

function addChannels(pid: number, list: string[]) {
  list.forEach((name, i) => sql.run('INSERT INTO channels (portal_id, id, number, name, search) VALUES (?, ?, ?, ?, ?)', [pid, `c${i}`, i + 1, name, searchKey(name)]));
}
function addVod(pid: number, kind: string, list: string[], cat = 'k') {
  list.forEach((name, i) => vodRow(pid, kind, cat, { id: `${kind}${i}`, name }, i, 0, ''));
}

describe('search route', () => {
  test('words in any order, prefixes, punctuation and diacritics (movies)', async () => {
    const pid = addPortal(portal);
    addVod(pid, 'series', ['Star Trek: The Next Generation', 'Star Trek: Voyager', 'Star Wars: Andor', 'Amélie']);
    for (const q of ['star trek next generation', 'generation star trek', 'Star Trek: The Next Generation', 'gen trek', 'the next generation', 'STAR  TREK, next-gen!']) {
      expect(names((await search(pid, q)).series), q).toEqual(['Star Trek: The Next Generation']);
    }
    expect(names((await search(pid, 'amelie')).series)).toEqual(['Amélie']);
    expect(names((await search(pid, 'trek')).series)).toEqual(['Star Trek: Voyager', 'Star Trek: The Next Generation']);
    expect((await search(pid, 'zzzzzz')).series).toEqual([]);
  });

  test('"&" and "and" match each other; provider decorations do not block', async () => {
    const pid = addPortal(portal);
    addVod(pid, 'vod', ['Tom & Jerry', 'EN | Dune (2021) [4K]', 'UK: Dune: Part Two [FHD]']);
    expect(names((await search(pid, 'tom and jerry')).vod)).toEqual(['Tom & Jerry']);
    expect(names((await search(pid, 'tom & jerry')).vod)).toEqual(['Tom & Jerry']);
    expect(names((await search(pid, 'dune')).vod)).toEqual(['EN | Dune (2021) [4K]', 'UK: Dune: Part Two [FHD]']);
    // The exact title ignores the decorations.
    expect(names((await search(pid, 'Dune 4K')).vod)[0]).toBe('EN | Dune (2021) [4K]');
  });

  test('channels: same matching, fields as before', async () => {
    const pid = addPortal(portal);
    addChannels(pid, ['UK | BBC One HD', 'BBC Two', 'Sky Sports Main Event', 'Sports Sky Extra']);
    const res = await search(pid, 'sky sports');
    expect(names(res.live)).toEqual(['Sky Sports Main Event', 'Sports Sky Extra']);
    expect(Object.keys(res.live[0]).sort()).toEqual(['archive', 'archive_hours', 'genre_id', 'id', 'logo', 'name', 'now_start', 'now_stop', 'now_title', 'number']);
    expect(Object.keys(res).sort()).toEqual(['live', 'series', 'vod']);
    expect(names((await search(pid, 'bbc')).live)).toEqual(['UK | BBC One HD', 'BBC Two']); // same key length: channel number
    expect(names((await search(pid, 'bbc one hd')).live)).toEqual(['UK | BBC One HD']);
  });

  test('ranking: exact, starts with, words in order, any order, then shorter first', async () => {
    const pid = addPortal(portal);
    addVod(pid, 'vod', [
      'The Big Lebowski Story Extended Cut', // any order? no: in order after "big"
      'Making of Lebowski Big',
      'Big Lebowski Extras',
      'Big Lebowski',
      'Watching The Big Lebowski',
      'Big Lebowski Club',
    ]);
    expect(names((await search(pid, 'big lebowski')).vod)).toEqual([
      'Big Lebowski', // exact
      'Big Lebowski Club', // starts with, shorter
      'Big Lebowski Extras', // starts with
      'Watching The Big Lebowski', // in order
      'The Big Lebowski Story Extended Cut', // in order, longer
      'Making of Lebowski Big', // any order
    ]);
    // Same length: channel number decides.
    const p2 = addPortal(portal);
    addChannels(p2, ['Alpha Two', 'Alpha One']);
    expect(names((await search(p2, 'alpha')).live)).toEqual(['Alpha Two', 'Alpha One']);
  });

  test('stop words are ignored only when other words remain', async () => {
    const pid = addPortal(portal);
    addVod(pid, 'vod', ['Lord Rings Reloaded', 'The', 'A Star Is Born']);
    expect(names((await search(pid, 'lord of the rings')).vod)).toEqual(['Lord Rings Reloaded']);
    expect(names((await search(pid, 'the')).vod)).toEqual(['The']);
    expect(names((await search(pid, 'a star')).vod)).toEqual(['A Star Is Born']);
  });

  test('typo fallback: one edit in words of 5+ characters, only when nothing else matches', async () => {
    const pid = addPortal(portal);
    addVod(pid, 'series', ['Star Trek: The Next Generation', 'Generation Kill']);
    expect(names((await search(pid, 'star trek next generaton')).series)).toEqual(['Star Trek: The Next Generation']);
    expect(names((await search(pid, 'genrration')).series)).toEqual(['Generation Kill', 'Star Trek: The Next Generation']);
    expect(names((await search(pid, 'staar trek')).series)).toEqual(['Star Trek: The Next Generation']);
    expect((await search(pid, 'staaar trek')).series).toEqual([]); // two edits
    expect(names((await search(pid, 'starr trek')).series)).toEqual(['Star Trek: The Next Generation']);
    // Short words never get typo tolerance; two edits do not match.
    expect((await search(pid, 'strk')).series).toEqual([]);
    expect((await search(pid, 'genreratn')).series).toEqual([]);
    // The exact path wins: no fuzzy extras when something matches.
    expect(names((await search(pid, 'generation')).series)).toEqual(['Generation Kill', 'Star Trek: The Next Generation']);
    // Mixed: a short word must match exactly while a long one may have a typo.
    expect(names((await search(pid, 'next generaton')).series)).toEqual(['Star Trek: The Next Generation']);
    expect((await search(pid, 'nxt generaton')).series).toEqual([]);
    // Channels too, and no long word means no fuzzy pass.
    addChannels(pid, ['Discovery Channel']);
    expect(names((await search(pid, 'discovry')).live)).toEqual(['Discovery Channel']);
  });

  test('limits: 60 per category, a movie in several categories once', async () => {
    const pid = addPortal(portal);
    addVod(pid, 'vod', Array.from({ length: 80 }, (_, i) => `Film ${String(i).padStart(2, '0')}`));
    addVod(pid, 'vod', ['Film 00', 'Film 01'], 'other');
    const res = await search(pid, 'film');
    expect(res.vod).toHaveLength(60);
    expect(new Set(res.vod.map((v: any) => v.id)).size).toBe(60);
    expect(res.vod[0]).toMatchObject({ name: 'Film 00' });
    expect(Object.keys(res.vod[0]).sort()).toEqual(['category_id', 'duration', 'extra', 'genres', 'id', 'name', 'o_name', 'poster', 'rating', 'year']);
    addChannels(pid, Array.from({ length: 70 }, (_, i) => `News ${i}`));
    expect((await search(pid, 'news')).live).toHaveLength(60);
  });

  test('punctuation-only and short queries find nothing', async () => {
    const pid = addPortal(portal);
    addVod(pid, 'vod', ['Something']);
    expect(await search(pid, '?!')).toEqual({ live: [], vod: [], series: [] });
    expect(await search(pid, 'x')).toEqual({ live: [], vod: [], series: [] });
  });

  test('now-playing comes with matched channels, and the items endpoint hides the search column', async () => {
    const pid = addPortal(portal);
    startSync(pid);
    await waitSyncIdle(pid);
    const res = await search(pid, 'channel 1');
    expect(res.live[0]).toMatchObject({ id: '100', name: 'Channel 1', now_title: 'Show 2 on Channel 1' });
    addVod(pid, 'vod', ['Hidden Col']);
    const item = (await get(`/api/p/${pid}/vod/items/vod0`)).json();
    expect(item.name).toBe('Hidden Col');
    expect(item).not.toHaveProperty('search');
  });
});

describe('rows synced after the migration are searchable', () => {
  test('a re-sync with changed names updates the key', async () => {
    const pid = addPortal(portal);
    startSync(pid);
    await waitSyncIdle(pid);
    expect(sql.get('SELECT search FROM channels WHERE portal_id = ? AND id = ?', [pid, '100'])).toEqual({ search: ' channel 1 ' });
    portal.state.channels[0].name = 'FR | Café Müller [4K]';
    startSync(pid);
    await waitSyncIdle(pid);
    expect(names((await search(pid, 'cafe muller')).live)).toEqual(['FR | Café Müller [4K]']);
    expect((await search(pid, 'channel 1')).live.map((c: any) => c.id)).toEqual([]);

    vodRow(pid, 'vod', 'k', { id: 'm', name: 'Old' }, 0, 0, '');
    vodRow(pid, 'vod', 'k', { id: 'm', name: 'Renamed Éclair' }, 0, 1, '');
    expect(names((await search(pid, 'eclair')).vod)).toEqual(['Renamed Éclair']);
    expect((await search(pid, 'old')).vod).toEqual([]);
  });

  test('channels without a name get the generated one', async () => {
    const pid = addPortal(portal);
    portal.state.channels = [{ id: '900', number: '9', cmd: 'x' } as any];
    startSync(pid);
    await waitSyncIdle(pid);
    expect(names((await search(pid, 'channel 900')).live)).toEqual(['Channel 900']);
  });
});

describe('searchHits', () => {
  test('no words, no hits', () => {
    const scope: Scope = { table: 'channels', where: 'portal_id = :pid', params: { pid: 1 }, tieBreak: 'number', groupById: false };
    expect(searchHits(scope, parseQuery(''), 10)).toEqual([]);
  });
});

describe('migration', () => {
  const open = async (dir: string) => {
    process.env.DATA_DIR = dir;
    vi.resetModules();
    return import('../src/db.ts');
  };
  const prev = process.env.DATA_DIR;
  afterAll(() => {
    process.env.DATA_DIR = prev;
    vi.resetModules();
  });

  test('a fresh database ends at the latest user_version with the search columns', () => {
    expect(sql.get('PRAGMA user_version')).toEqual({ user_version: 2 });
    for (const t of ['channels', 'vod_items']) {
      expect((db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name)).toContain('search');
    }
  });

  test('an old database (no search column, version 0) is upgraded and backfilled once', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumen-mig-'));
    const first = await open(dir);
    const pid = Number(first.sql.run("INSERT INTO portals (name, url, mac) VALUES ('P', 'http://p/', '00:1A:79:00:00:01')").lastInsertRowid);
    first.sql.run("INSERT INTO channels (portal_id, id, name) VALUES (?, 'c1', 'EN | Café [HD]')", [pid]);
    first.sql.run("INSERT INTO vod_items (portal_id, kind, category_id, id, name) VALUES (?, 'vod', 'k', 'v1', 'Tom & Jerry (1940)')", [pid]);
    for (const t of ['channels', 'vod_items']) first.db.exec(`ALTER TABLE ${t} DROP COLUMN search`);
    first.db.exec('PRAGMA user_version = 0');
    first.db.close();

    const upgraded = await open(dir);
    expect(upgraded.sql.get('PRAGMA user_version')).toEqual({ user_version: 2 });
    expect(upgraded.sql.get('SELECT search FROM channels')).toEqual({ search: ' cafe ' });
    expect(upgraded.sql.get('SELECT search FROM vod_items')).toEqual({ search: ' tom and jerry ' });

    // Already migrated: nothing runs again (a rewritten key stays).
    upgraded.sql.run("UPDATE channels SET search = 'kept'");
    upgraded.migrate();
    expect(upgraded.sql.get('SELECT search FROM channels')).toEqual({ search: 'kept' });

    // A failing migration rolls back and leaves the version alone.
    upgraded.db.exec('PRAGMA user_version = 0');
    expect(() => upgraded.migrate()).toThrow(/duplicate column/);
    expect(upgraded.sql.get('PRAGMA user_version')).toEqual({ user_version: 0 });
    upgraded.db.close();
  });
});

describe('migration 2 (apostrophes)', () => {
  test('keys written by migration 1 (apostrophe as space) are rebuilt', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumen-mig-'));
    process.env.DATA_DIR = dir;
    vi.resetModules();
    const m = await import('../src/db.ts');
    const pid = Number(m.sql.run("INSERT INTO portals (name, url, mac) VALUES ('P', 'http://p/', '00:1A:79:00:00:01')").lastInsertRowid);
    m.sql.run("INSERT INTO channels (portal_id, id, name, search) VALUES (?, 'c1', 'Grey’s Anatomy', ' grey s anatomy ')", [pid]);
    m.sql.run("INSERT INTO vod_items (portal_id, kind, category_id, id, name, search) VALUES (?, 'vod', 'k', 'v1', 'Don''t Look Up', ' don t look up ')", [pid]);
    m.db.exec('PRAGMA user_version = 1');
    m.db.close();
    vi.resetModules();
    const again = await import('../src/db.ts');
    expect(again.sql.get('PRAGMA user_version')).toEqual({ user_version: 2 });
    expect(again.sql.get('SELECT search FROM channels')).toEqual({ search: ' greys anatomy ' });
    expect(again.sql.get('SELECT search FROM vod_items')).toEqual({ search: ' dont look up ' });
    again.db.close();
  });
});

describe('category search', () => {
  const inCat = async (pid: number, q: string, extra = '') => (await get(`/api/p/${pid}/vod/items?category=k&q=${encodeURIComponent(q)}${extra}`)).json();

  function setup() {
    const pid = addPortal(portal);
    sql.run("INSERT INTO categories (portal_id, kind, id, title, synced_at) VALUES (?, 'vod', 'k', 'K', ?)", [pid, Math.floor(Date.now() / 1000)]);
    addVod(pid, 'vod', ['Star Trek: The Next Generation', 'Star Trek: Voyager', 'Trek Star Wars', 'Grey’s Anatomy', 'Amélie']);
    addVod(pid, 'vod', ['Star Elsewhere'], 'other');
    return pid;
  }

  test('smart matching and ranking inside the category, with total and paging', async () => {
    const pid = setup();
    const res = await inCat(pid, 'trek star');
    expect(res.complete).toBe(true);
    expect(res.total).toBe(3);
    expect(names(res.items)).toEqual(['Trek Star Wars', 'Star Trek: Voyager', 'Star Trek: The Next Generation']);
    expect(Object.keys(res.items[0]).sort()).toEqual(['category_id', 'duration', 'extra', 'genres', 'id', 'name', 'o_name', 'poster', 'rating', 'year']);
    const page2 = await inCat(pid, 'trek star', '&limit=2&offset=2');
    expect(page2.total).toBe(3);
    expect(names(page2.items)).toEqual(['Star Trek: The Next Generation']);
    expect((await inCat(pid, 'trek star', '&limit=2&offset=5')).items).toEqual([]);
    expect(names((await inCat(pid, 'star elsewhere')).items)).toEqual([]); // other category
    expect(names((await inCat(pid, 'AMELIE')).items)).toEqual(['Amélie']);
  });

  test('apostrophes: "greys" and "grey\'s" both match', async () => {
    const pid = setup();
    for (const q of ['greys', "grey's", 'grey’s anatomy', 'greys anat']) expect(names((await inCat(pid, q)).items), q).toEqual(['Grey’s Anatomy']);
    expect(names((await search(pid, "grey's")).vod)).toEqual(['Grey’s Anatomy']);
  });

  test('typo fallback with total and paging', async () => {
    const pid = setup();
    const res = await inCat(pid, 'generaton star');
    expect(res.total).toBe(1);
    expect(names(res.items)).toEqual(['Star Trek: The Next Generation']);
    // Typo matches paged: the second page is past the end.
    const past = await inCat(pid, 'generaton star', '&offset=1');
    expect(past).toMatchObject({ items: [], total: 1 });
    expect(await inCat(pid, 'zzzzzz')).toMatchObject({ items: [], total: 0 });
    expect(await inCat(pid, '?!')).toMatchObject({ items: [], total: 0 });
  });
});

test('the migration is exported for tests and idempotent at the current version', () => {
  expect(() => migrate()).not.toThrow();
});
