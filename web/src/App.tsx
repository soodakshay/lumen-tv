import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { BrowserRouter, Navigate, NavLink, Route, Routes } from 'react-router';
import { api } from './api';
import { IconGuide, IconHistory, IconMovie, IconSearch, IconSeries, IconSettings, IconTv } from './components/Icons';
import { PlayerProvider } from './components/PlayerOverlay';
import { Spinner } from './components/ui';
import { GuidePage } from './pages/GuidePage';
import { HistoryPage } from './pages/HistoryPage';
import { LivePage } from './pages/LivePage';
import { PortalForm } from './pages/PortalForm';
import { SearchPage } from './pages/SearchPage';
import { SettingsPage } from './pages/SettingsPage';
import { VodPage } from './pages/VodPage';
import { PortalProvider, usePortal } from './state';

const NAV = [
  { to: '/live', label: 'Live TV', icon: <IconTv /> },
  { to: '/guide', label: 'Guide', icon: <IconGuide /> },
  { to: '/movies', label: 'Movies', icon: <IconMovie /> },
  { to: '/series', label: 'Series', icon: <IconSeries /> },
  { to: '/history', label: 'History', icon: <IconHistory /> },
  { to: '/search', label: 'Search', icon: <IconSearch /> },
  { to: '/settings', label: 'Settings', icon: <IconSettings /> },
];

export default function App() {
  const qc = useQueryClient();
  const auth = useQuery({ queryKey: ['auth'], queryFn: () => api<{ required: boolean; ok: boolean }>('/api/auth') });
  useEffect(() => {
    const on = () => qc.invalidateQueries({ queryKey: ['auth'] });
    window.addEventListener('lumen:unauthorized', on);
    return () => window.removeEventListener('lumen:unauthorized', on);
  }, [qc]);

  if (auth.isLoading) return <Spinner />;
  if (auth.error) return <div className="empty">Can't reach the Lumen server. ({(auth.error as Error).message})</div>;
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
