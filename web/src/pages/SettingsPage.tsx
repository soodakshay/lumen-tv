import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { api } from '../api';
import { usePortal } from '../state';
import type { Category, Portal } from '../types';

const ago = (ts: number | null) => {
  if (!ts) return 'never';
  const m = Math.round((Date.now() / 1000 - ts) / 60);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
};

export function SettingsPage() {
  const { portals, portal, setActive } = usePortal();
  const qc = useQueryClient();
  const status = useQuery({
    queryKey: ['status'],
    queryFn: () => api<{ ffmpeg: boolean; settings: { epgHours?: number } }>('/api/status'),
  });
  const auth = useQuery({ queryKey: ['auth'], queryFn: () => api<{ required: boolean; ok: boolean }>('/api/auth') });

  const refresh = () => qc.invalidateQueries({ queryKey: ['portals'] });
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
