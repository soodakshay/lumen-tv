import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { api } from '../api';
import { AIRPLAY_KEY, airplayToTv } from '../components/CastButtons';
import { LANGUAGES } from '../tracks';
import { fmtWindow } from '../downloads';
import { usePortal } from '../state';
import type { Category, DownloadWindow, Portal } from '../types';

const ago = (ts: number | null) => {
  if (!ts) return 'never';
  const m = Math.round((Date.now() / 1000 - ts) / 60);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
};

/** Download-hour presets (server time). */
const WINDOWS: Record<string, DownloadWindow> = {
  '1-7': { start: 1, end: 7 },
  '0-6': { start: 0, end: 6 },
  '2-8': { start: 2, end: 8 },
  '23-7': { start: 23, end: 7 },
};

function windowValue(w: DownloadWindow | null | undefined): string {
  if (!w) return 'any';
  return Object.keys(WINDOWS).find((k) => WINDOWS[k].start === w.start && WINDOWS[k].end === w.end) ?? 'custom';
}

export function SettingsPage() {
  const { portals, portal, setActive } = usePortal();
  const qc = useQueryClient();
  const status = useQuery({
    queryKey: ['status'],
    queryFn: () =>
      api<{
        ffmpeg: boolean;
        settings: {
          epgHours?: number;
          downloadConcurrency?: number;
          downloadWindow?: DownloadWindow | null;
          deleteAfterSaveOffline?: boolean;
          autoDeleteWatchedDays?: number;
          audioLanguage?: string;
        };
      }>('/api/status'),
  });
  const auth = useQuery({ queryKey: ['auth'], queryFn: () => api<{ required: boolean; ok: boolean }>('/api/auth') });

  const refresh = () => qc.invalidateQueries({ queryKey: ['portals'] });
  const saveSetting = async (json: object) => {
    await api('/api/settings', { method: 'PUT', json });
    qc.invalidateQueries({ queryKey: ['status'] });
    qc.invalidateQueries({ queryKey: ['downloads'] });
  };
  const sync = async (p: Portal, body: object) => {
    await api(`/api/portals/${p.id}/sync`, { method: 'POST', json: body }).catch((e) => alert(e.message));
    refresh();
  };
  const remove = async (p: Portal) => {
    if (!confirm(`Remove ${p.name}? Favorites and history for it will be deleted.`)) return;
    await api(`/api/portals/${p.id}`, { method: 'DELETE' });
    refresh();
  };

  return (
    <div className="page">
      <h1>Settings</h1>

      <section className="settings-section">
        <div className="section-head">
          <h2>Playlists</h2>
          <Link className="btn" to="/settings/portals/new">
            + Add portal
          </Link>
        </div>
        {portals.map((p) => (
          <div key={p.id} className={`card portal-card ${portal?.id === p.id ? 'current' : ''}`}>
            <div className="pc-main">
              <div className="pc-name">
                {p.name} {portal?.id === p.id && <span className="pill">Active</span>}
              </div>
              <div className="pc-sub">{p.url}</div>
              <div className="pc-sub">
                MAC {p.mac}
                {p.expiry ? ` · Expires ${p.expiry}` : ''}
              </div>
              <div className="pc-sub">
                {p.sync.running ? (
                  <span className="syncing">
                    Syncing: {p.sync.stage}
                    {p.sync.progress != null ? ` (${p.sync.progress}%)` : '…'}
                  </span>
                ) : p.sync.error ? (
                  <span className="err">Last sync failed: {p.sync.error}</span>
                ) : (
                  <>
                    Synced {ago(p.last_sync_at)} · Guide {ago(p.last_epg_at)}
                  </>
                )}
              </div>
            </div>
            <div className="pc-actions">
              {portal?.id !== p.id && (
                <button className="btn primary" onClick={() => setActive(p.id)}>
                  Use
                </button>
              )}
              <button className="btn" disabled={p.sync.running} onClick={() => sync(p, {})}>
                Sync now
              </button>
              <button className="btn" disabled={p.sync.running} onClick={() => sync(p, { epgOnly: true })}>
                Update guide
              </button>
              <button
                className="btn"
                disabled={p.sync.running}
                onClick={() =>
                  confirm('Download every movie and series listing now? Large libraries can take a long time.') && sync(p, { full: true })
                }
              >
                Full library sync
              </button>
              <Link className="btn" to={`/settings/portals/${p.id}`}>
                Edit
              </Link>
              <button className="btn danger" onClick={() => remove(p)}>
                Remove
              </button>
            </div>
          </div>
        ))}
      </section>

      {portal && <GroupManager pid={portal.id} />}

      <section className="settings-section">
        <h2>Preferences</h2>
        <label className="row-setting">
          TV guide range
          <select
            className="select"
            value={status.data?.settings.epgHours ?? 24}
            onChange={async (e) => {
              await api('/api/settings', { method: 'PUT', json: { epgHours: Number(e.target.value) } });
              qc.invalidateQueries({ queryKey: ['status'] });
            }}
          >
            {[12, 24, 48, 72, 168].map((h) => (
              <option key={h} value={h}>
                {h < 48 ? `${h} hours` : `${h / 24} days`}
              </option>
            ))}
          </select>
        </label>
        <label className="row-setting">
          Preferred audio language
          <select
            className="select"
            value={status.data?.settings.audioLanguage ?? ''}
            onChange={(e) => saveSetting({ audioLanguage: e.target.value })}
          >
            <option value="">Provider default</option>
            {Object.entries(LANGUAGES).map(([code, l]) => (
              <option key={code} value={code}>
                {l.name}
              </option>
            ))}
          </select>
        </label>
        <p className="setting-hint">
          Played automatically when a movie, episode or channel has it. Switch tracks in the player with the speech bubble.
        </p>
        <label className="row-setting">
          Downloads at once
          <select
            className="select"
            value={status.data?.settings.downloadConcurrency ?? 1}
            onChange={async (e) => {
              await api('/api/settings', { method: 'PUT', json: { downloadConcurrency: Number(e.target.value) } });
              qc.invalidateQueries({ queryKey: ['status'] });
              qc.invalidateQueries({ queryKey: ['downloads'] });
            }}
          >
            <option value={1}>1 (safest)</option>
            <option value={2}>2</option>
            <option value={3}>3</option>
          </select>
        </label>
        <label className="row-setting">
          Download hours
          <select
            className="select"
            value={windowValue(status.data?.settings.downloadWindow)}
            onChange={async (e) => {
              await api('/api/settings', { method: 'PUT', json: { downloadWindow: WINDOWS[e.target.value] ?? null } });
              qc.invalidateQueries({ queryKey: ['status'] });
              qc.invalidateQueries({ queryKey: ['downloads'] });
            }}
          >
            <option value="any">Any time</option>
            {Object.entries(WINDOWS).map(([k, w]) => (
              <option key={k} value={k}>
                {fmtWindow(w)}
              </option>
            ))}
            {windowValue(status.data?.settings.downloadWindow) === 'custom' && (
              <option value="custom">{fmtWindow(status.data!.settings.downloadWindow!)}</option>
            )}
          </select>
        </label>
        <p className="setting-hint">
          Queued downloads start only during these hours (server time), so they don't compete with what you're watching.
          On the Downloads page, Start now runs one right away.
        </p>
        <p className="setting-hint">
          More than one only helps if your provider allows several streams at once. Otherwise downloads fail and retry, and
          they can interrupt what you're watching.
        </p>
        <label className="row-setting">
          Delete from server after Save offline
          <select
            className="select"
            value={status.data?.settings.deleteAfterSaveOffline ? 'on' : 'off'}
            onChange={(e) => saveSetting({ deleteAfterSaveOffline: e.target.value === 'on' })}
          >
            <option value="off">Off</option>
            <option value="on">On</option>
          </select>
        </label>
        <label className="row-setting">
          Delete watched downloads
          <select
            className="select"
            value={status.data?.settings.autoDeleteWatchedDays ?? 0}
            onChange={(e) => saveSetting({ autoDeleteWatchedDays: Number(e.target.value) })}
          >
            <option value={0}>Never</option>
            {[1, 3, 7, 30].map((d) => (
              <option key={d} value={d}>
                After {d} day{d === 1 ? '' : 's'}
              </option>
            ))}
          </select>
        </label>
        <p className="setting-hint">
          These free up space on the server. Watched means played to the end. Copies saved on a device are kept.
        </p>
        <AirplaySetting />
      </section>

      <section className="settings-section">
        <h2>Server</h2>
        <div className="card">
          <div>
            ffmpeg:{' '}
            {status.data?.ffmpeg ? (
              <span className="ok">available</span>
            ) : (
              <span className="err">not found — MPEG-TS channels won't play on iPhone. Install ffmpeg on the server.</span>
            )}
          </div>
          <p className="hint">
            On iPhone: open this site in Safari → Share → <b>Add to Home Screen</b> to use it full-screen like an app.
          </p>
          {auth.data?.required && (
            <button
              className="btn"
              onClick={async () => {
                await api('/api/auth/logout', { method: 'POST' });
                qc.invalidateQueries();
              }}
            >
              Log out
            </button>
          )}
        </div>
      </section>
    </div>
  );
}

function GroupManager({ pid }: { pid: number }) {
  const qc = useQueryClient();
  const [kind, setKind] = useState<'live' | 'vod' | 'series'>('live');
  const [open, setOpen] = useState(false);
  const cats = useQuery({
    queryKey: [kind === 'live' ? 'live-cats' : 'vod-cats', pid, ...(kind === 'live' ? [] : [kind])],
    queryFn: () => api<Category[]>(`/api/p/${pid}/${kind}/categories`),
    enabled: open,
  });
  const toggle = async (c: Category) => {
    await api(`/api/p/${pid}/categories/${kind}/${encodeURIComponent(c.id)}`, { method: 'PUT', json: { hidden: !c.hidden } });
    qc.invalidateQueries({ queryKey: [kind === 'live' ? 'live-cats' : 'vod-cats', pid] });
    qc.invalidateQueries({ queryKey: ['channels', pid] });
  };
  return (
    <section className="settings-section">
      <div className="section-head">
        <h2>Manage groups</h2>
        <button className="btn" onClick={() => setOpen(!open)}>
          {open ? 'Done' : 'Show / hide groups'}
        </button>
      </div>
      {open && (
        <div className="card">
          <div className="season-tabs">
            {(['live', 'vod', 'series'] as const).map((k) => (
              <button key={k} className={`chip ${kind === k ? 'active' : ''}`} onClick={() => setKind(k)}>
                {k === 'live' ? 'Live TV' : k === 'vod' ? 'Movies' : 'Series'}
              </button>
            ))}
          </div>
          <ul className="group-manager">
            {(cats.data ?? []).map((c) => (
              <li key={c.id}>
                <label>
                  <input type="checkbox" checked={!c.hidden} onChange={() => toggle(c)} />
                  {c.title}
                  {c.count != null && <span className="group-count">{c.count}</span>}
                </label>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

/** Per device (localStorage): whether AirPlay sends the video itself to the TV, see airplayToTv. */
function AirplaySetting() {
  const [on, setOn] = useState(airplayToTv);
  return (
    <>
      <label className="row-setting">
        AirPlay video to the TV
        <select
          className="select"
          value={on ? 'on' : 'off'}
          onChange={(e) => {
            localStorage.setItem(AIRPLAY_KEY, e.target.value === 'on' ? '1' : '0');
            setOn(e.target.value === 'on');
          }}
        >
          <option value="off">Off (Screen Mirroring)</option>
          <option value="on">On</option>
        </select>
      </label>
      <p className="setting-hint">
        This device only. Off: use Screen Mirroring from Control Center; the TV shows the video as part of the screen
        and works with any TV. On: the player's AirPlay button sends the video to the TV, which then loads it from
        your server itself. Only for a TV that can reach the server, such as an Apple TV with Tailscale.
      </p>
    </>
  );
}
