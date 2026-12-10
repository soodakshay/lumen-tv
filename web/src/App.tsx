import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { BrowserRouter, Navigate, NavLink, Route, Routes } from 'react-router';
import { api } from './api';
import { IconDownload, IconGuide, IconHistory, IconMovie, IconSearch, IconSeries, IconSettings, IconTv } from './components/Icons';
import { PlayerProvider } from './components/PlayerOverlay';
import { Spinner } from './components/ui';
import { DownloadsPage } from './pages/DownloadsPage';
import { GuidePage } from './pages/GuidePage';
import { HistoryPage } from './pages/HistoryPage';
import { LivePage } from './pages/LivePage';
import { PortalForm } from './pages/PortalForm';
import { SearchPage } from './pages/SearchPage';
import { SettingsPage } from './pages/SettingsPage';
import { VodPage } from './pages/VodPage';
import { offline } from './offline';
import { PortalProvider, usePortal } from './state';

const NAV = [
  { to: '/live', label: 'Live TV', icon: <IconTv /> },
  { to: '/guide', label: 'Guide', icon: <IconGuide /> },
  { to: '/movies', label: 'Movies', icon: <IconMovie /> },
  { to: '/series', label: 'Series', icon: <IconSeries /> },
  { to: '/history', label: 'History', icon: <IconHistory /> },
  { to: '/downloads', label: 'Downloads', icon: <IconDownload /> },
  { to: '/search', label: 'Search', icon: <IconSearch /> },
  { to: '/settings', label: 'Settings', icon: <IconSettings /> },
];

export default function App() {
  const qc = useQueryClient();
  const auth = useQuery({
    queryKey: ['auth'],
    networkMode: 'always',
    // A server that doesn't answer (e.g. the NUC is off but the VPN is on) shows the offline view instead of a spinner.
    queryFn: () => api<{ required: boolean; ok: boolean }>('/api/auth', { signal: AbortSignal.timeout(8000) }),
  });
  useEffect(() => {
    const on = () => qc.invalidateQueries({ queryKey: ['auth'] });
    // Re-check the server when the connection changes or the app comes back to the front: switches between
    // the offline view (saved videos) and the full app.
    const onVisible = () => document.visibilityState === 'visible' && on();
    window.addEventListener('lumen:unauthorized', on);
    window.addEventListener('online', on);
    window.addEventListener('offline', on);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('lumen:unauthorized', on);
      window.removeEventListener('online', on);
      window.removeEventListener('offline', on);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [qc]);

  if (auth.isPending) return <Spinner />;
  if (auth.error) return <Offline error={auth.error as Error} />;
  if (auth.data?.required && !auth.data.ok) return <Login />;

  return (
    <BrowserRouter>
      <PortalProvider>
        <PlayerProvider>
          <div className="app">
            <nav className="rail">
              <div className="brand">Lumen</div>
              {NAV.map((n) => (
                <NavLink key={n.to} to={n.to} className="rail-link">
                  {n.icon}
                  <span>{n.label}</span>
                </NavLink>
              ))}
            </nav>
            <main className="main">
              <SyncBanner />
              <Routes>
                <Route path="/" element={<Navigate to="/live" replace />} />
                <Route path="/live" element={<RequirePortal><LivePage /></RequirePortal>} />
                <Route path="/guide" element={<RequirePortal><GuidePage /></RequirePortal>} />
                <Route path="/movies" element={<RequirePortal><VodPage key="vod" kind="vod" /></RequirePortal>} />
                <Route path="/series" element={<RequirePortal><VodPage key="series" kind="series" /></RequirePortal>} />
                <Route path="/history" element={<RequirePortal><HistoryPage /></RequirePortal>} />
                <Route path="/downloads" element={<DownloadsPage />} />
                <Route path="/search" element={<RequirePortal><SearchPage /></RequirePortal>} />
                <Route path="/settings" element={<SettingsPage />} />
                <Route path="/settings/portals/new" element={<PortalForm />} />
                <Route path="/settings/portals/:id" element={<PortalForm />} />
                <Route path="*" element={<Navigate to="/live" replace />} />
              </Routes>
            </main>
          </div>
        </PlayerProvider>
      </PortalProvider>
    </BrowserRouter>
  );
}

/** Server unreachable (no network, or it's down): offer the videos saved on this device. */
function Offline({ error }: { error: Error }) {
  const qc = useQueryClient();
  const retry = (
    <button className="btn" onClick={() => qc.invalidateQueries({ queryKey: ['auth'] })}>
      Try again
    </button>
  );
  if (!offline.list().length) {
    return (
      <div className="empty offline-empty">
        <p>Can't reach the Lumen server. ({error.message})</p>
        {retry}
      </div>
    );
  }
  return (
    <BrowserRouter>
      <PortalProvider>
        <PlayerProvider>
          <main className="main offline-main">
            <div className="offline-bar">
              <span>Can't reach the Lumen server.</span>
              {retry}
            </div>
            <DownloadsPage offline />
          </main>
        </PlayerProvider>
      </PortalProvider>
    </BrowserRouter>
  );
}

function RequirePortal({ children }: { children: ReactNode }) {
  const { portal, loading } = usePortal();
  if (loading) return <Spinner />;
  if (!portal) return <PortalForm welcome />;
  return <>{children}</>;
}

function SyncBanner() {
  const { portal } = usePortal();
  if (!portal?.sync.running) return null;
  return (
    <div className="sync-banner">
      <span className="dot" /> Syncing {portal.name}: {portal.sync.stage}
      {portal.sync.progress != null ? ` (${portal.sync.progress}%)` : '…'}
    </div>
  );
}

function Login() {
  const qc = useQueryClient();
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await api('/api/auth/login', { method: 'POST', json: { password } });
      qc.invalidateQueries();
    } catch (err: any) {
      setError(err.message);
    }
  };
  return (
    <div className="login">
      <form className="form card" onSubmit={submit}>
        <h1>Lumen TV</h1>
        <label>
          Password
          <input type="password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        {error && <div className="notice err">{error}</div>}
        <button className="btn primary" type="submit">
          Sign in
        </button>
      </form>
    </div>
  );
}
