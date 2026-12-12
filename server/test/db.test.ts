import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { config } from '../src/config.ts';
import { allSettings, db, getPortal, getSetting, setSetting, sql, tx } from '../src/db.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

function addPortal(name = 'P') {
  return Number(sql.run('INSERT INTO portals (name, url, mac) VALUES (?, ?, ?)', [name, 'http://p/', '00:1A:79:00:00:01']).lastInsertRowid);
}

describe('schema', () => {
  test('creates the database file in DATA_DIR with all tables', () => {
    expect(fs.existsSync(path.join(config.dataDir, 'lumen.db'))).toBe(true);
    const tables = sql.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    expect(tables.map((t) => t.name)).toEqual(['categories', 'channels', 'downloads', 'epg', 'favorites', 'follows', 'history', 'login_ips', 'portals', 'settings', 'totp', 'vod_items']);
  });

  test('enables WAL and foreign keys', () => {
    expect(sql.get('PRAGMA journal_mode')).toEqual({ journal_mode: 'wal' });
    expect(sql.get('PRAGMA foreign_keys')).toEqual({ foreign_keys: 1 });
  });

  test('deleting a portal cascades to its rows', () => {
    const id = addPortal();
    sql.run('INSERT INTO channels (portal_id, id, name) VALUES (?, ?, ?)', [id, 'c1', 'Chan']);
    sql.run('INSERT INTO favorites (portal_id, kind, item_id) VALUES (?, ?, ?)', [id, 'live', 'c1']);
    sql.run('DELETE FROM portals WHERE id = ?', [id]);
    expect(sql.get('SELECT COUNT(*) AS n FROM channels WHERE portal_id = ?', [id])).toEqual({ n: 0 });
    expect(sql.get('SELECT COUNT(*) AS n FROM favorites WHERE portal_id = ?', [id])).toEqual({ n: 0 });
  });

  test('adds newer portal columns to an existing database exactly once', async () => {
    vi.resetModules();
    const again = await import('../src/db.ts'); // same DATA_DIR: columns already exist
    const cols = (again.db.prepare('PRAGMA table_info(portals)').all() as { name: string }[]).map((c) => c.name);
    expect(cols.filter((c) => c === 'stb_model' || c === 'detected_model')).toEqual(['stb_model', 'detected_model']);
    again.db.close();
    vi.resetModules();
  });

  test('creates DATA_DIR (recursively) on import', async () => {
    const nested = path.join(config.dataDir, 'nested', 'deeper');
    const prev = process.env.DATA_DIR;
    process.env.DATA_DIR = nested;
    try {
      vi.resetModules();
      const fresh = await import('../src/db.ts');
      expect(fs.existsSync(path.join(nested, 'lumen.db'))).toBe(true);
      fresh.db.close();
    } finally {
      process.env.DATA_DIR = prev;
      vi.resetModules();
    }
  });
});

describe('sql helper', () => {
  test('binds positional params, converting undefined/booleans/objects', () => {
    const row = sql.get('SELECT ? AS u, ? AS t, ? AS f, ? AS o, ? AS n, ? AS s, ? AS i', [undefined, true, false, { a: [1] }, null, 'str', 5]);
    expect(row).toEqual({ u: null, t: 1, f: 0, o: '{"a":[1]}', n: null, s: 'str', i: 5 });
  });

  test('binds named params', () => {
    expect(sql.get('SELECT :a AS a, :b AS b, :c AS c', { a: 'x', b: true, c: undefined })).toEqual({ a: 'x', b: 1, c: null });
  });

  test('works without params', () => {
    expect(sql.all('SELECT 1 AS one UNION ALL SELECT 2')).toEqual([{ one: 1 }, { one: 2 }]);
    expect(sql.get('SELECT 1 AS one WHERE 0')).toBeUndefined();
  });

  test('run returns changes and lastInsertRowid', () => {
    const res = sql.run('INSERT INTO settings (key, value) VALUES (?, ?)', ['run-test', '1']);
    expect(res.changes).toBe(1);
    expect(Number(res.lastInsertRowid)).toBeGreaterThan(0);
  });

  test('caches prepared statements per query string', () => {
    const spy = vi.spyOn(db, 'prepare');
    const q = 'SELECT 42 AS cached_answer';
    expect(sql.get(q)).toEqual({ cached_answer: 42 });
    expect(sql.get(q)).toEqual({ cached_answer: 42 });
    expect(sql.all(q)).toEqual([{ cached_answer: 42 }]);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('tx', () => {
  test('commits and returns the callback result', () => {
    const result = tx(() => {
      sql.run('INSERT INTO settings (key, value) VALUES (?, ?)', ['tx-ok', '"yes"']);
      return 'done';
    });
    expect(result).toBe('done');
    expect(getSetting('tx-ok', null)).toBe('yes');
  });

  test('rolls back and rethrows on error', () => {
    const boom = new Error('boom');
    expect(() =>
      tx(() => {
        sql.run('INSERT INTO settings (key, value) VALUES (?, ?)', ['tx-fail', '1']);
        throw boom;
      }),
    ).toThrow(boom);
    expect(sql.get('SELECT * FROM settings WHERE key = ?', ['tx-fail'])).toBeUndefined();
    expect(db.isTransaction).toBe(false);
  });
});

describe('settings', () => {
  test('getSetting returns the fallback when missing', () => {
    expect(getSetting('missing', 'fb')).toBe('fb');
  });

  test('setSetting stores JSON and upserts', () => {
    setSetting('theme', { dark: true });
    expect(getSetting('theme', null)).toEqual({ dark: true });
    setSetting('theme', 'light');
    expect(getSetting('theme', null)).toBe('light');
    expect(sql.all('SELECT * FROM settings WHERE key = ?', ['theme'])).toHaveLength(1);
  });

  test('getSetting returns the fallback for invalid JSON; allSettings skips such rows', () => {
    sql.run('INSERT INTO settings (key, value) VALUES (?, ?)', ['broken', 'not json']);
    setSetting('num', 3);
    expect(getSetting('broken', 'fb')).toBe('fb');
    const all = allSettings();
    expect(all).not.toHaveProperty('broken');
    expect(all).toMatchObject({ num: 3, theme: 'light', 'tx-ok': 'yes' });
  });
});

describe('getPortal', () => {
  test('returns the row or undefined', () => {
    const id = addPortal('Mine');
    expect(getPortal(id)).toMatchObject({ id, name: 'Mine', url: 'http://p/', mac: '00:1A:79:00:00:01', api_url: null });
    expect(typeof getPortal(id)!.created_at).toBe('number');
    expect(getPortal(999_999)).toBeUndefined();
  });
});
