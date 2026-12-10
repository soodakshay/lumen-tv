import { useEffect, useState, type ReactNode } from 'react';
import { img } from '../api';
import { useNow } from '../hooks';
import { IconClose } from './Icons';

export function Sheet({ onClose, children, wide }: { onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div className={`sheet ${wide ? 'sheet-wide' : ''}`} onClick={(e) => e.stopPropagation()} role="dialog">
        <button className="icon-btn sheet-close" onClick={onClose} aria-label="Close">
          <IconClose />
        </button>
        {children}
      </div>
    </div>
  );
}

export function Logo({ src, name, className = 'logo' }: { src: string | null; name: string; className?: string }) {
  // Remember which src failed (not a boolean) so a new src gets a fresh attempt without an effect race.
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (!src || failedSrc === src) {
    const initials = name
      .replace(/[^\p{L}\p{N} ]/gu, '')
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0])
      .join('')
      .toUpperCase();
    return <div className={`${className} logo-fallback`}>{initials || '•'}</div>;
  }
  return <img className={className} src={img(src)} alt="" loading="lazy" decoding="async" onError={() => setFailedSrc(src)} />;
}

export function Progress({ start, stop }: { start: number | null; stop: number | null }) {
  const now = useNow();
  if (!start || !stop || stop <= start) return null;
  const pct = Math.min(100, Math.max(0, ((now - start) / (stop - start)) * 100));
  return (
    <div className="progress">
      <div style={{ width: `${pct}%` }} />
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function Spinner({ label }: { label?: string }) {
  return (
    <div className="spinner-wrap">
      <div className="spinner" aria-label="Loading" />
      {label && <div className="spinner-label">{label}</div>}
    </div>
  );
}

export interface Group {
  id: string;
  title: string;
  count?: number | null;
  icon?: ReactNode;
}

/** Vertical group list on wide screens, horizontal chips on phones (pure CSS switch). */
export function GroupList({ groups, active, onSelect }: { groups: Group[]; active: string; onSelect: (id: string) => void }) {
  return (
    <nav className="groups">
      {groups.map((g) => (
        <button key={g.id} className={`group ${g.id === active ? 'active' : ''}`} onClick={() => onSelect(g.id)}>
          {g.icon}
          <span className="group-title">{g.title}</span>
          {g.count != null && <span className="group-count">{g.count}</span>}
        </button>
      ))}
    </nav>
  );
}
