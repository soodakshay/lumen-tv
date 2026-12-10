import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { api, parseJson } from '../api';
import { IconClose, IconInfo, IconPlay } from '../components/Icons';
import { usePlayer } from '../components/PlayerOverlay';
import { Empty, Logo, Spinner } from '../components/ui';
import { fmtDuration, fmtTime, useHistory, useLocalStorage } from '../hooks';
import { usePortal } from '../state';
import type { HistoryEntry, VodItem, VodKind } from '../types';
import { VodDetail } from './VodPage';

type Tab = 'vod' | 'episode';

/** What the player stores with an episode's history entry (see Episodes in VodPage). */
export interface EpisodeData {
  seriesId?: string;
  seriesKind?: VodKind;
  seriesName?: string;
  seasonName?: string;
  episode?: number;
  episodeName?: string;
  cmd?: string;
  seasonId?: string;
  episodeId?: string;
}

/** Same threshold the rest of the app uses for "watched". */
const DONE = 0.95;

const TABS: { id: Tab; label: string; empty: string }[] = [
  { id: 'vod', label: 'Movies', empty: 'Movies you watch will show up here.' },
  { id: 'episode', label: 'Shows', empty: 'Episodes you watch will show up here.' },
];

/** "Today", "Yesterday", or a date (with the year only when it isn't this year). */
export function dayLabel(ts: number, now = Date.now()): string {
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const d = new Date(ts * 1000);
  const today = new Date(now);
  const diff = Math.round((day(today) - day(d)) / 86_400_000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString([], {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    ...(d.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}),
  });
}

/** "Season 2 · Pilot". Older entries only have the "series:season:episode" id to go on. */
export function episodeLabel(id: string, d: EpisodeData): string {
  const [season, num] = id.split(':').slice(-2);
  return `${d.seasonName ?? `Season ${season}`} · ${d.episodeName ?? `Episode ${num}`}`;
}

const fraction = (h: HistoryEntry) => (h.duration ? Math.min(1, h.position / h.duration) : 0);
const resumeAt = (h: HistoryEntry) => (fraction(h) < DONE && h.position > 30 ? h.position : 0);

function status(h: HistoryEntry): string {
  if (fraction(h) >= DONE) return 'Watched';
  if (h.duration) return `${fmtDuration(h.duration - h.position)} left`;
  return `Stopped at ${fmtDuration(h.position)}`;
}

export function HistoryPage() {
  const { pid } = usePortal();
  const qc = useQueryClient();
  const player = usePlayer();
  const [tab, setTab] = useLocalStorage<Tab>('lumen.history.tab', 'vod');
  const hist = useHistory(pid, tab);
  const [detail, setDetail] = useState<{ kind: VodKind; item: VodItem } | null>(null);
  const current = TABS.find((t) => t.id === tab)!;

  const days = useMemo(() => {
    const out: { label: string; items: HistoryEntry[] }[] = [];
    const now = Date.now();
    for (const h of hist.data ?? []) {
      const label = dayLabel(h.watched_at, now);
      const last = out.at(-1);
      if (last?.label === label) last.items.push(h);
      else out.push({ label, items: [h] });
    }
    return out;
  }, [hist.data]);

  const refresh = () => qc.invalidateQueries({ queryKey: ['history', pid] });

  const remove = async (h: HistoryEntry) => {
    await api(`/api/p/${pid}/history/${tab}/${encodeURIComponent(h.id)}`, { method: 'DELETE' });
    await refresh();
  };

  const clear = async () => {
    if (!confirm(`Clear all ${current.label.toLowerCase()} history? Resume points will be lost.`)) return;
    await api(`/api/p/${pid}/history?kind=${tab}`, { method: 'DELETE' });
    await refresh();
  };

  const play = (h: HistoryEntry) => {
    const start = resumeAt(h);
    if (tab === 'vod') {
      player.open({
        title: h.name ?? '',
        req: { kind: 'vod', id: h.id, start },
        history: { kind: 'vod', itemId: h.id, poster: h.poster },
      });
      return;
    }
    const d = parseJson<EpisodeData>(h.data, {});
    // Entries saved before episodes stored how to play them: open the show instead.
    if (!(d.cmd || d.episodeId) || !d.seriesId || !d.seriesKind || d.episode === undefined) return showDetail(h);
    player.open({
      title: d.seriesName ?? h.name ?? '',
      subtitle: episodeLabel(h.id, d),
      req: {
        kind: 'episode',
        seriesKind: d.seriesKind,
        seriesId: d.seriesId,
        cmd: d.cmd,
        episode: d.episode,
        seasonId: d.seasonId,
        episodeId: d.episodeId,
        start,
      },
      history: { kind: 'episode', itemId: h.id, poster: h.poster, data: d },
    });
  };

  const showDetail = (h: HistoryEntry) => {
    if (tab === 'vod') return setDetail({ kind: 'vod', item: { id: h.id, name: h.name ?? '', poster: h.poster } });
    const d = parseJson<EpisodeData>(h.data, {});
    setDetail({
      kind: d.seriesKind ?? 'series',
      item: { id: d.seriesId ?? h.id.split(':')[0], name: d.seriesName ?? h.name ?? '', poster: h.poster },
    });
  };

  return (
    <div className="page history-page">
      <div className="history-head">
        <h1>History</h1>
        <div className="history-tabs" role="tablist">
          {TABS.map((t) => (
            <button key={t.id} role="tab" aria-selected={t.id === tab} className={`chip ${t.id === tab ? 'active' : ''}`} onClick={() => setTab(t.id)}>
              {t.label}
            </button>
          ))}
        </div>
        {(hist.data?.length ?? 0) > 0 && (
          <button className="btn small history-clear" onClick={clear}>
            Clear
          </button>
        )}
      </div>

      {hist.isLoading ? (
        <Spinner />
      ) : hist.error ? (
        <Empty>{(hist.error as Error).message}</Empty>
      ) : !days.length ? (
        <Empty>{current.empty}</Empty>
      ) : (
        days.map((g) => (
          <section key={g.label} className="history-day">
            <h2>{g.label}</h2>
            <ul className="history-list">
              {g.items.map((h) => {
                const d = tab === 'episode' ? parseJson<EpisodeData>(h.data, {}) : null;
                const title = (d?.seriesName ?? h.name) || 'Untitled';
                const pct = fraction(h);
                return (
                  <li key={h.id} className="history-row">
                    <button className="history-main" onClick={() => play(h)}>
                      <div className="history-thumb">
                        <Logo src={h.poster} name={title} className="poster-pic" />
                      </div>
                      <div className="history-text">
                        <div className="history-title">{title}</div>
                        {d && <div className="history-sub">{episodeLabel(h.id, d)}</div>}
                        <div className="history-meta">
                          {status(h)} · {fmtTime(h.watched_at)}
                        </div>
                        {pct > 0 && (
                          <div className="progress">
                            <div style={{ width: `${pct * 100}%` }} />
                          </div>
                        )}
                      </div>
                      <span className="history-action">
                        <IconPlay width={14} height={14} /> {pct >= DONE ? 'Play again' : resumeAt(h) ? 'Resume' : 'Play'}
                      </span>
                    </button>
                    <button className="icon-btn" aria-label={`Details for ${title}`} onClick={() => showDetail(h)}>
                      <IconInfo width={18} height={18} />
                    </button>
                    <button className="icon-btn" aria-label={`Remove ${title} from history`} onClick={() => remove(h)}>
                      <IconClose width={18} height={18} />
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        ))
      )}
      {detail && <VodDetail kind={detail.kind} item={detail.item} onClose={() => setDetail(null)} />}
    </div>
  );
}
