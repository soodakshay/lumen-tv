import fs from 'node:fs';
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'vitest';
import { buildApp } from '../src/app.ts';
import { autoDeleteWatchedDays, cleanupTiming, deleteAfterSaveOffline, deleteWatchedDownloads, initCleanup, stopCleanup } from '../src/cleanup.ts';
import { setSetting, sql } from '../src/db.ts';
import { downloadFile, downloadsDir, getDownload } from '../src/downloads.ts';
import { nowSec } from '../src/http.ts';
import { addPortal, waitFor } from './helpers/feat-util.ts';
import { startMockPortal } from './helpers/mockPortal.ts';

const portal = await startMockPortal();
const app = await buildApp({ logger: false });
const pid = addPortal(portal);
const DAY = 86_400;

/** A download row (with its file when ready), inserted directly: no ffmpeg needed. */
function addDl(id: string, kind: 'vod' | 'episode', itemId: string, status = 'ready') {
  sql.run(
    `INSERT INTO downloads (id, portal_id, kind, item_id, title, request, status, created_at) VALUES (?, ?, ?, ?, 'T', ?, ?, ?)`,
    [id, pid, kind, itemId, JSON.stringify({ kind, id: itemId }), status, nowSec()],
  );
  if (status === 'ready') {
    fs.mkdirSync(downloadsDir(), { recursive: true });
    fs.writeFileSync(downloadFile(id), 'mp4');
  }
}
function watched(kind: string, itemId: string, position: number, duration: number, daysAgo: number) {
  sql.run('INSERT INTO history (portal_id, kind, item_id, position, duration, watched_at) VALUES (?, ?, ?, ?, ?, ?)', [
    pid,
    kind,
    itemId,
    position,
    duration,
    nowSec() - daysAgo * DAY,
  ]);
}
const ids = () => sql.all<{ id: string }>('SELECT id FROM downloads ORDER BY id').map((r) => r.id);
const put = (payload: object) => app.inject({ method: 'PUT', url: '/api/settings', payload });

beforeEach(() => {
  sql.run("DELETE FROM settings WHERE key IN ('autoDeleteWatchedDays', 'deleteAfterSaveOffline')");
  setSetting('downloadWindow', null);
});
afterEach(() => {
  stopCleanup();
  sql.run('DELETE FROM downloads');
  sql.run('DELETE FROM history');
  fs.rmSync(downloadsDir(), { recursive: true, force: true });
});
afterAll(async () => {
  await app.close();
  await portal.close();
});

describe('settings', () => {
  test('defaults: off', async () => {
    expect(autoDeleteWatchedDays()).toBe(0);
    expect(deleteAfterSaveOffline()).toBe(false);
    expect((await app.inject('/api/downloads')).json()).toMatchObject({ deleteAfterSaveOffline: false, autoDeleteWatchedDays: 0 });
  });

  test('PUT /api/settings saves both and the downloads list reports them', async () => {
    const res = await put({ deleteAfterSaveOffline: true, autoDeleteWatchedDays: 7 });
    expect(res.json()).toMatchObject({ deleteAfterSaveOffline: true, autoDeleteWatchedDays: 7 });
    expect((await app.inject('/api/downloads')).json()).toMatchObject({ deleteAfterSaveOffline: true, autoDeleteWatchedDays: 7 });
    await put({ deleteAfterSaveOffline: false, autoDeleteWatchedDays: 0 });
    expect(deleteAfterSaveOffline()).toBe(false);
    expect(autoDeleteWatchedDays()).toBe(0);
  });

  test('bad values are refused with 400', async () => {
    for (const bad of [1, 'true', null]) {
      const res = await put({ deleteAfterSaveOffline: bad });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'deleteAfterSaveOffline must be true or false' });
    }
    for (const bad of [2, -1, '7', 7.5, null, true]) {
      const res = await put({ autoDeleteWatchedDays: bad });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'autoDeleteWatchedDays must be one of 0, 1, 3, 7, 30' });
    }
    expect(autoDeleteWatchedDays()).toBe(0);
  });

  test('odd stored values read as off', () => {
    setSetting('autoDeleteWatchedDays', 5);
    setSetting('deleteAfterSaveOffline', 'yes');
    expect(autoDeleteWatchedDays()).toBe(0);
    expect(deleteAfterSaveOffline()).toBe(false);
  });
});

describe('deleting watched downloads', () => {
  test('deletes ready downloads watched to the end more than N days ago, and their files', () => {
    addDl('a-old', 'vod', 'm1');
    watched('vod', 'm1', 95, 100, 8);
    addDl('b-recent', 'vod', 'm2');
    watched('vod', 'm2', 100, 100, 2);
    addDl('c-half', 'episode', 's:1:1');
    watched('episode', 's:1:1', 50, 100, 30);
    addDl('d-unwatched', 'episode', 's:1:2');
    addDl('e-nolength', 'vod', 'm3');
    watched('vod', 'm3', 100, 0, 30);
    addDl('f-queued', 'vod', 'm4', 'queued');
    watched('vod', 'm4', 100, 100, 30);
    addDl('g-episode', 'episode', 's:1:3');
    watched('episode', 's:1:3', 99, 100, 10);
    // Same item id watched as another kind: not this download.
    addDl('h-otherkind', 'episode', 'm5');
    watched('vod', 'm5', 100, 100, 30);

    expect(deleteWatchedDownloads(7)).toEqual(expect.arrayContaining(['a-old', 'g-episode']));
    expect(ids()).toEqual(['b-recent', 'c-half', 'd-unwatched', 'e-nolength', 'f-queued', 'h-otherkind']);
    expect(fs.existsSync(downloadFile('a-old'))).toBe(false);
    expect(fs.existsSync(downloadFile('b-recent'))).toBe(true);
    expect(deleteWatchedDownloads(1)).toEqual(['b-recent']);
  });

  test('off (0) deletes nothing; the default reads the setting', () => {
    addDl('a', 'vod', 'm1');
    watched('vod', 'm1', 100, 100, 60);
    expect(deleteWatchedDownloads()).toEqual([]);
    expect(deleteWatchedDownloads(0)).toEqual([]);
    setSetting('autoDeleteWatchedDays', 30);
    expect(deleteWatchedDownloads()).toEqual(['a']);
    expect(getDownload('a')).toBeNull();
  });

  test('runs shortly after start, then on a timer; stop cancels it', async () => {
    Object.assign(cleanupTiming, { firstRunMs: 10, everyMs: 30 });
    setSetting('autoDeleteWatchedDays', 1);
    addDl('a', 'vod', 'm1');
    watched('vod', 'm1', 100, 100, 2);
    initCleanup();
    await waitFor(() => ids().length === 0, 2000, 'first run');
    addDl('b', 'vod', 'm2');
    watched('vod', 'm2', 100, 100, 2);
    await waitFor(() => ids().length === 0, 2000, 'timer run');
    stopCleanup();
    addDl('c', 'vod', 'm3');
    watched('vod', 'm3', 100, 100, 2);
    await new Promise((r) => setTimeout(r, 80));
    expect(ids()).toEqual(['c']);
    Object.assign(cleanupTiming, { firstRunMs: 30_000, everyMs: 3600_000 });
  });
});
