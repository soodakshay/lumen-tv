import type { FastifyInstance } from 'fastify';
import { LANGUAGES } from '../tracks.ts';
import { dropClient, getClient } from '../clients.ts';
import { allSettings, getPortal, setSetting, sql, type PortalRow } from '../db.ts';
import { AUTO_DELETE_DAYS } from '../cleanup.ts';
import { MAX_CONCURRENT_DOWNLOADS, pump } from '../downloads.ts';
import { HttpError, intParam } from '../http.ts';
import { identity, normalizeMac, normalizeUrl, StalkerClient } from '../stalker.ts';
import { getSyncState, startSync, syncEpg } from '../sync.ts';
import { hasFfmpeg } from '../stream.ts';

interface PortalBody {
  name?: string;
  url?: string;
  mac?: string;
  serial?: string;
  device_id?: string;
  device_id2?: string;
  signature?: string;
  login?: string;
  password?: string;
  timezone?: string;
  stb_model?: string;
  detected_model?: string;
}

const opt = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** STB model names end up in a request header, so keep them to plain model-like tokens. */
function model(v: unknown) {
  const m = opt(v)?.toUpperCase() ?? null;
  if (m && !/^[A-Z0-9_-]{2,20}$/.test(m)) throw new HttpError(400, 'Invalid STB model');
  return m;
}

function cleanBody(b: PortalBody) {
  const url = normalizeUrl(b.url ?? '');
  return {
    name: opt(b.name) ?? new URL(url).hostname,
    url,
    mac: normalizeMac(b.mac ?? ''),
    serial: opt(b.serial),
    device_id: opt(b.device_id),
    device_id2: opt(b.device_id2),
    signature: opt(b.signature),
    login: opt(b.login),
    password: opt(b.password),
    timezone: opt(b.timezone),
    stb_model: model(b.stb_model),
    detected_model: model(b.detected_model),
  };
}

/** Never send the portal password back to the browser. */
function publicPortal(p: PortalRow) {
  const { password, ...rest } = p;
  return { ...rest, has_password: Boolean(password), sync: getSyncState(p.id) };
}

export async function portalRoutes(app: FastifyInstance) {
  app.get('/api/status', async () => ({ ffmpeg: await hasFfmpeg(), settings: allSettings() }));

  app.put('/api/settings', async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.epgHours !== undefined) {
      const h = Number(body.epgHours);
      if (!Number.isFinite(h) || h < 3 || h > 168) throw new HttpError(400, 'epgHours must be between 3 and 168');
      setSetting('epgHours', Math.round(h));
    }
    if (body.downloadWindow !== undefined) {
      const w = body.downloadWindow as { start?: unknown; end?: unknown } | null;
      const ok = (h: unknown) => Number.isInteger(h) && (h as number) >= 0 && (h as number) <= 23;
      if (w !== null && !(w && ok(w.start) && ok(w.end) && w.start !== w.end)) {
        throw new HttpError(400, 'downloadWindow must be null or {start, end}: different hours 0–23');
      }
      setSetting('downloadWindow', w && { start: w.start, end: w.end });
      pump();
    }
    if (body.downloadConcurrency !== undefined) {
      const n = Number(body.downloadConcurrency);
      if (!Number.isInteger(n) || n < 1 || n > MAX_CONCURRENT_DOWNLOADS) {
        throw new HttpError(400, `downloadConcurrency must be 1–${MAX_CONCURRENT_DOWNLOADS}`);
      }
      setSetting('downloadConcurrency', n);
      pump(); // start more queued downloads right away when the limit went up
    }
    if (body.deleteAfterSaveOffline !== undefined) {
      if (typeof body.deleteAfterSaveOffline !== 'boolean') throw new HttpError(400, 'deleteAfterSaveOffline must be true or false');
      setSetting('deleteAfterSaveOffline', body.deleteAfterSaveOffline);
    }
    if (body.audioLanguage !== undefined) {
      if (body.audioLanguage !== '' && !Object.hasOwn(LANGUAGES, body.audioLanguage as string)) {
        throw new HttpError(400, `audioLanguage must be '' or one of ${Object.keys(LANGUAGES).join(', ')}`);
      }
      setSetting('audioLanguage', body.audioLanguage);
    }
    if (body.autoDeleteWatchedDays !== undefined) {
      if (!AUTO_DELETE_DAYS.includes(body.autoDeleteWatchedDays as number)) {
        throw new HttpError(400, `autoDeleteWatchedDays must be one of ${AUTO_DELETE_DAYS.join(', ')}`);
      }
      setSetting('autoDeleteWatchedDays', body.autoDeleteWatchedDays);
    }
    return allSettings();
  });

  app.get('/api/portals', async () => sql.all<PortalRow>('SELECT * FROM portals ORDER BY id').map(publicPortal));

  app.get('/api/portals/:id', async (req) => {
    const p = getPortal(intParam((req.params as any).id));
    if (!p) throw new HttpError(404, 'Portal not found');
    return publicPortal(p);
  });

  /** Try credentials without saving them. */
  app.post('/api/portals/test', async (req) => {
    const body = cleanBody((req.body ?? {}) as PortalBody);
    const client = new StalkerClient(body);
    await client.authenticate();
    const [info, genres] = await Promise.all([client.accountInfo(), client.liveGenres().catch(() => [])]);
    const ident = identity(body);
    return {
      ok: true,
      apiUrl: client.apiUrl,
      serial: ident.serial,
      model: client.model,
      expiry: info?.phone ?? info?.end_date ?? null,
      liveGroups: genres.length,
    };
  });

  app.post('/api/portals', async (req) => {
    const b = cleanBody((req.body ?? {}) as PortalBody);
    const res = sql.run(
      `INSERT INTO portals (name, url, mac, serial, device_id, device_id2, signature, login, password, timezone, stb_model, detected_model)
       VALUES (:name, :url, :mac, :serial, :device_id, :device_id2, :signature, :login, :password, :timezone, :stb_model, :detected_model)`,
      b,
    );
    const id = Number(res.lastInsertRowid);
    startSync(id);
    return publicPortal(getPortal(id)!);
  });

  app.put('/api/portals/:id', async (req) => {
    const id = intParam((req.params as any).id);
    const existing = getPortal(id);
    if (!existing) throw new HttpError(404, 'Portal not found');
    const raw = (req.body ?? {}) as PortalBody;
    const b = cleanBody(raw);
    // Blank password field on edit means "keep the current one".
    if (!b.password && raw.password === undefined) b.password = existing.password;
    const credsChanged = b.url !== existing.url || b.mac !== existing.mac;
    // A fresh test result wins; otherwise keep what auto-detection found unless the device changed.
    b.detected_model ??= credsChanged ? null : existing.detected_model;
    sql.run(
      `UPDATE portals SET name = :name, url = :url, mac = :mac, serial = :serial, device_id = :device_id,
         device_id2 = :device_id2, signature = :signature, login = :login, password = :password, timezone = :timezone,
         stb_model = :stb_model, detected_model = :detected_model
         ${credsChanged ? ', api_url = NULL' : ''}
       WHERE id = :id`,
      { ...b, id },
    );
    dropClient(id);
    return publicPortal(getPortal(id)!);
  });

  app.delete('/api/portals/:id', async (req) => {
    const id = intParam((req.params as any).id);
    sql.run('DELETE FROM portals WHERE id = ?', [id]);
    dropClient(id);
    return { ok: true };
  });

  app.post('/api/portals/:id/sync', async (req) => {
    const id = intParam((req.params as any).id);
    if (!getPortal(id)) throw new HttpError(404, 'Portal not found');
    const { full, epgOnly } = (req.body ?? {}) as { full?: boolean; epgOnly?: boolean };
    if (epgOnly) {
      await syncEpg(id);
      return getSyncState(id);
    }
    return startSync(id, { full: Boolean(full) });
  });

  app.get('/api/portals/:id/sync', async (req) => getSyncState(intParam((req.params as any).id)));

  app.get('/api/portals/:id/account', async (req) => {
    const c = getClient(intParam((req.params as any).id));
    return (await c.accountInfo()) ?? {};
  });
}
