import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { config } from './config.ts';
import { searchKey } from './searchText.ts';

fs.mkdirSync(config.dataDir, { recursive: true });

export const db = new DatabaseSync(path.join(config.dataDir, 'lumen.db'));

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS portals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  mac TEXT NOT NULL,
  serial TEXT,
  device_id TEXT,
  device_id2 TEXT,
  signature TEXT,
  login TEXT,
  password TEXT,
  timezone TEXT,
  api_url TEXT,
  expiry TEXT,
  last_sync_at INTEGER,
  last_epg_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- kind: live | vod | series
CREATE TABLE IF NOT EXISTS categories (
  portal_id INTEGER NOT NULL REFERENCES portals(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0,
  censored INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0,
  item_count INTEGER,
  synced_at INTEGER,
  PRIMARY KEY (portal_id, kind, id)
);

CREATE TABLE IF NOT EXISTS channels (
  portal_id INTEGER NOT NULL REFERENCES portals(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  number INTEGER,
  name TEXT NOT NULL,
  logo TEXT,
  cmd TEXT,
  genre_id TEXT,
  xmltv_id TEXT,
  archive INTEGER NOT NULL DEFAULT 0,
  archive_hours INTEGER,
  censored INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (portal_id, id)
);
CREATE INDEX IF NOT EXISTS channels_genre ON channels(portal_id, genre_id, number);
CREATE INDEX IF NOT EXISTS channels_name ON channels(portal_id, name COLLATE NOCASE);

-- Movies and series share a table; an item can appear in several categories.
CREATE TABLE IF NOT EXISTS vod_items (
  portal_id INTEGER NOT NULL REFERENCES portals(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  category_id TEXT NOT NULL,
  id TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0,
  gen INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL,
  o_name TEXT,
  description TEXT,
  year TEXT,
  rating TEXT,
  poster TEXT,
  cmd TEXT,
  duration TEXT,
  genres TEXT,
  director TEXT,
  actors TEXT,
  added TEXT,
  extra TEXT,
  PRIMARY KEY (portal_id, kind, category_id, id)
);
CREATE INDEX IF NOT EXISTS vod_sort ON vod_items(portal_id, kind, category_id, sort);
CREATE INDEX IF NOT EXISTS vod_id ON vod_items(portal_id, kind, id);
CREATE INDEX IF NOT EXISTS vod_name ON vod_items(portal_id, kind, name COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS epg (
  portal_id INTEGER NOT NULL REFERENCES portals(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL,
  start INTEGER NOT NULL,
  stop INTEGER NOT NULL,
  title TEXT,
  descr TEXT,
  program_id TEXT,
  PRIMARY KEY (portal_id, channel_id, start)
);
CREATE INDEX IF NOT EXISTS epg_stop ON epg(portal_id, stop);

-- kind: live | vod | series
CREATE TABLE IF NOT EXISTS favorites (
  portal_id INTEGER NOT NULL REFERENCES portals(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  item_id TEXT NOT NULL,
  title TEXT,
  poster TEXT,
  data TEXT,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (portal_id, kind, item_id)
);

-- kind: live | vod | episode (item_id = seriesId:seasonId:episode)
CREATE TABLE IF NOT EXISTS history (
  portal_id INTEGER NOT NULL REFERENCES portals(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  item_id TEXT NOT NULL,
  title TEXT,
  poster TEXT,
  data TEXT,
  position REAL NOT NULL DEFAULT 0,
  duration REAL NOT NULL DEFAULT 0,
  watched_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (portal_id, kind, item_id)
);
CREATE INDEX IF NOT EXISTS history_recent ON history(portal_id, kind, watched_at);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

-- Movies/episodes saved to DATA_DIR/downloads/<id>.mp4 (see downloads.ts).
CREATE TABLE IF NOT EXISTS downloads (
  id TEXT PRIMARY KEY,
  portal_id INTEGER NOT NULL REFERENCES portals(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  item_id TEXT NOT NULL,
  title TEXT NOT NULL,
  subtitle TEXT,
  poster TEXT,
  request TEXT NOT NULL,
  data TEXT,
  status TEXT NOT NULL,
  progress REAL,
  bytes INTEGER,
  duration REAL,
  error TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (portal_id, kind, item_id)
);

-- Shows whose new episodes download automatically (see follows.ts). known = JSON array of episode item ids already seen.
CREATE TABLE IF NOT EXISTS follows (
  portal_id INTEGER NOT NULL REFERENCES portals(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  series_id TEXT NOT NULL,
  title TEXT NOT NULL,
  poster TEXT,
  known TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  checked_at INTEGER,
  error TEXT,
  PRIMARY KEY (portal_id, kind, series_id)
);

-- Two-factor login (auth.ts). One row at most. enrolled = 0 while the secret waits for its first valid code;
-- last_step is the newest TOTP time step used (replay protection). Kept out of settings: /api/status returns those.
CREATE TABLE IF NOT EXISTS totp (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  secret TEXT NOT NULL,
  enrolled INTEGER NOT NULL DEFAULT 0,
  last_step INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
`);

export type Params = Record<string, unknown> | unknown[];

const cache = new Map<string, StatementSync>();

function stmt(query: string): StatementSync {
  let s = cache.get(query);
  if (!s) {
    s = db.prepare(query);
    cache.set(query, s);
  }
  return s;
}

function value(v: unknown) {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v !== null && typeof v === 'object') return JSON.stringify(v);
  return v;
}

function bind(params?: Params): any[] {
  if (params === undefined) return [];
  if (Array.isArray(params)) return params.map(value);
  const o: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) o[k] = value(v);
  return [o];
}

/** Columns added after the first release: add them to existing databases on startup. */
const portalCols = new Set((db.prepare('PRAGMA table_info(portals)').all() as { name: string }[]).map((c) => c.name));
for (const col of ['stb_model', 'detected_model']) {
  if (!portalCols.has(col)) db.exec(`ALTER TABLE portals ADD COLUMN ${col} TEXT`);
}
// Recordings (downloads of kind 'recording'): when to record, unix seconds.
const downloadCols = new Set((db.prepare('PRAGMA table_info(downloads)').all() as { name: string }[]).map((c) => c.name));
for (const col of ['start_at', 'end_at']) {
  if (!downloadCols.has(col)) db.exec(`ALTER TABLE downloads ADD COLUMN ${col} INTEGER`);
}

/**
 * Versioned migrations (PRAGMA user_version). Each runs once, in a transaction, then bumps the version.
 *  1: `search` column on channels and vod_items (normalized title, see searchText.ts), backfilled for existing rows.
 *  2: search keys rebuilt (apostrophes removed).
 */
const rebuildSearchKeys = () => {
  db.function('lumen_search', { deterministic: true }, (name) => searchKey(String(name)));
  for (const table of ['channels', 'vod_items']) db.exec(`UPDATE ${table} SET search = lumen_search(name)`);
};
const MIGRATIONS: (() => void)[] = [
  () => {
    for (const table of ['channels', 'vod_items']) db.exec(`ALTER TABLE ${table} ADD COLUMN search TEXT NOT NULL DEFAULT ''`);
    rebuildSearchKeys();
  },
  // 2: apostrophes are removed instead of becoming spaces ("Grey's" -> "greys"): rebuild the keys.
  rebuildSearchKeys,
  // 3: client addresses that have completed a full login (to alert on new ones).
  () => {
    db.exec('CREATE TABLE IF NOT EXISTS login_ips (ip TEXT PRIMARY KEY, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL)');
  },
];

export function migrate() {
  const { user_version: from } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  for (let v = from; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    try {
      MIGRATIONS[v]();
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}
migrate();

export const sql = {
  all<T = any>(query: string, params?: Params): T[] {
    return stmt(query).all(...bind(params)) as T[];
  },
  get<T = any>(query: string, params?: Params): T | undefined {
    return stmt(query).get(...bind(params)) as T | undefined;
  },
  run(query: string, params?: Params) {
    return stmt(query).run(...bind(params));
  },
};

export function tx<T>(fn: () => T): T {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function getSetting<T>(key: string, fallback: T): T {
  const row = sql.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', [key]);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return fallback;
  }
}

export function allSettings(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const row of sql.all<{ key: string; value: string }>('SELECT key, value FROM settings')) {
    try {
      out[row.key] = JSON.parse(row.value);
    } catch {
      /* ignore bad rows */
    }
  }
  return out;
}

export function setSetting(key: string, val: unknown) {
  sql.run(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [key, JSON.stringify(val)],
  );
}

export interface PortalRow {
  id: number;
  name: string;
  url: string;
  mac: string;
  serial: string | null;
  device_id: string | null;
  device_id2: string | null;
  signature: string | null;
  login: string | null;
  password: string | null;
  timezone: string | null;
  api_url: string | null;
  /** STB model chosen by the user; null = auto-detect. */
  stb_model: string | null;
  /** Model auto-detection found the portal accepts (used when stb_model is null). */
  detected_model: string | null;
  expiry: string | null;
  last_sync_at: number | null;
  last_epg_at: number | null;
  created_at: number;
}

export function getPortal(id: number): PortalRow | undefined {
  return sql.get<PortalRow>('SELECT * FROM portals WHERE id = ?', [id]);
}
