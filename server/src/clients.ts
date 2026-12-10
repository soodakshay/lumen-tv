import { getPortal, sql } from './db.ts';
import { HttpError } from './http.ts';
import { StalkerClient } from './stalker.ts';

const clients = new Map<number, StalkerClient>();

/** One authenticated client per portal, reused across requests. */
export function getClient(portalId: number): StalkerClient {
  const existing = clients.get(portalId);
  if (existing) return existing;
  const portal = getPortal(portalId);
  if (!portal) throw new HttpError(404, 'Portal not found');
  const client = new StalkerClient(
    portal,
    (url) => sql.run('UPDATE portals SET api_url = ? WHERE id = ?', [url, portalId]),
    (model) => sql.run('UPDATE portals SET detected_model = ? WHERE id = ?', [model, portalId]),
  );
  clients.set(portalId, client);
  return client;
}

export function dropClient(portalId: number) {
  clients.delete(portalId);
}

/** Mark a portal as in use (e.g. while streaming) so the watchdog keeps its session alive. */
export function touchClient(portalId: number) {
  const c = clients.get(portalId);
  if (c) c.lastUsed = Date.now();
}

/** MAG boxes ping the portal every couple of minutes; some portals drop the session otherwise. */
export function watchdogTick() {
  for (const c of clients.values()) {
    if (!c.token || Date.now() - c.lastUsed > 10 * 60_000) continue;
    const last = c.lastUsed;
    c.watchdog()
      .catch(() => {})
      .finally(() => {
        c.lastUsed = last;
      });
  }
}

setInterval(watchdogTick, 120_000).unref();
