import { useEffect, useMemo, useState } from 'react';
import { IconClose, IconDown, IconPlay } from '../components/Icons';
import { usePlayer, type OpenPlayer } from '../components/PlayerOverlay';
import { Empty, Logo, Spinner } from '../components/ui';
import { fmtBytes, fmtSpeed, fmtWindow, useDownloads } from '../downloads';
import { fmtDuration, fmtTime, useHistory } from '../hooks';
import { useFollows } from '../follows';
import { useOffline, type DeviceCopy } from '../offline';
import { usePortal } from '../state';
import type { Download, DownloadWindow, Follow, HistoryEntry } from '../types';

type Row = { id: string; server?: Download; device?: DeviceCopy; info: Download | DeviceCopy };
type Show = { key: string; title: string; poster: string | null; rows: Row[] };
type Entry = { row: Row } | { show: Show };

/** Episode item ids are "series:season:episode"; order by season, then episode. */
function byEpisode(a: Row, b: Row): number {
  const [, sa, ea] = a.info.itemId.split(':').map(Number);
  const [, sb, eb] = b.info.itemId.split(':').map(Number);
  return (sa || 0) - (sb || 0) || (ea || 0) - (eb || 0);
}

/** Movies stay single rows; episodes are grouped under their show, in the place of its newest download. */
function groupByShow(rows: Row[]): Entry[] {
  const out: Entry[] = [];
  const shows = new Map<string, Show>();
  for (const r of rows) {
    const d = r.info;
    if (d.kind !== 'episode') {
      out.push({ row: r });
      continue;
    }
    const key = `${d.portalId}:${d.itemId.split(':')[0]}`;
    let show = shows.get(key);
    if (!show) {
      show = { key, title: d.title, poster: d.poster, rows: [] };
      shows.set(key, show);
      out.push({ show });
    }
    show.rows.push(r);
  }
  for (const show of shows.values()) show.rows.sort(byEpisode);
  return out;
}

const pct = (n: number) => `${Math.round(n * 100)}%`;

/** "Tue 8 Dec, 20:00–21:02". */
export function fmtSlot(start: number, end: number): string {
  const day = new Date(start * 1000).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
  return `${day}, ${fmtTime(start)}–${fmtTime(end)}`;
}

function recordingStatus(d: Download): string | null {
  if (d.kind !== 'recording' || !d.startAt || !d.endAt) return null;
  if (d.status === 'scheduled') return `Scheduled · ${fmtSlot(d.startAt, d.endAt)}`;
  if (d.status !== 'downloading') return null;
  const min = (s: number) => Math.max(0, Math.round(s / 60));
  const total = min(d.endAt - d.startAt);
  const done = min(Math.min(Date.now() / 1000, d.endAt) - d.startAt);
  return [
    `Recording · ${done} of ${total} min`,
    d.bytes ? fmtBytes(d.bytes) : null,
    d.error?.startsWith('Reconnecting') ? 'reconnecting…' : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

function serverStatus(d: Download, window: DownloadWindow | null): string {
  const rec = recordingStatus(d);
  if (rec) return rec;
  switch (d.status) {
    case 'queued':
      return d.waiting && window ? `Waiting for download hours (${fmtWindow(window)})` : 'Waiting to download';
    case 'downloading': {
      const base = d.progress != null ? `Downloading ${pct(d.progress)}` : `Downloading${d.bytes ? ` · ${fmtBytes(d.bytes)}` : '…'}`;
      return d.speed != null ? `${base} · ${fmtSpeed(d.speed)}` : base;
    }
    case 'failed':
      return `Failed: ${d.error ?? 'unknown error'}`;
    default:
      return [d.bytes ? fmtBytes(d.bytes) : null, d.duration ? fmtDuration(d.duration) : null].filter(Boolean).join(' · ') || 'Ready';
  }
}

/** Where to resume: the history position unless it's (nearly) finished. */
function resumeFrom(h: HistoryEntry | undefined): number {
  if (!h || h.position <= 30) return 0;
  return h.duration && h.position / h.duration >= 0.95 ? 0 : h.position;
}

/** One line about the free-up-space settings, when either is on. */
function cleanupHint(afterSave: boolean, days: number) {
  const parts = [
    afterSave ? 'Downloads saved offline are deleted from the server.' : null,
    days ? `Watched downloads are deleted from the server after ${days} day${days === 1 ? '' : 's'}.` : null,
  ].filter(Boolean);
  return parts.length ? <p className="dl-hint dl-cleanup">{parts.join(' ')}</p> : null;
}

/**
 * Downloads on the server (queue, progress, retry, delete) and copies saved on this device.
 * `offline`: the server can't be reached, so only device copies are shown.
 */
export function DownloadsPage({ offline: offlineOnly = false }: { offline?: boolean }) {
  const { pid } = usePortal();
  const player = usePlayer();
  const downloads = useDownloads(!offlineOnly);
  const off = useOffline();
  const movies = useHistory(offlineOnly ? 0 : pid, 'vod');
  const episodes = useHistory(offlineOnly ? 0 : pid, 'episode');
  const [usage, setUsage] = useState<{ usage: number; quota: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const copies = off.list();

  useEffect(() => {
    let live = true;
    off.usage().then((u) => live && setUsage(u));
    return () => {
      live = false;
    };
  }, [off, copies.length]);

  const rows = useMemo<Row[]>(() => {
    const server = offlineOnly ? [] : downloads.items;
    const out: Row[] = server.map((d) => ({ id: d.id, server: d, device: copies.find((c) => c.id === d.id), info: d }));
    for (const c of copies) if (!out.some((r) => r.id === c.id)) out.push({ id: c.id, device: c, info: c });
    return out;
  }, [downloads.items, copies, offlineOnly]);
  const entries = useMemo(() => groupByShow(rows), [rows]);
  const toggle = (key: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const act = (fn: () => Promise<unknown>) => async () => {
    setError(null);
    try {
      await fn();
    } catch (err: any) {
      setError(err.message || 'Something went wrong');
    }
  };

  const isPlayable = (r: Row) => Boolean(r.device || r.server?.status === 'ready');
  /** What the player needs for a row; `after` = the show's later episodes, for Up next. */
  const openFor = (r: Row, after: Row[]): OpenPlayer => {
    const d = r.info;
    const h = (d.kind === 'vod' ? movies : episodes).data?.find((x) => x.id === d.itemId);
    const start = d.portalId === pid ? resumeFrom(h) : 0;
    const rest = after.filter(isPlayable);
    // A recording plays like a movie file (not as live TV), without history.
    if (d.kind === 'recording') {
      return { title: d.title, subtitle: d.subtitle ?? undefined, req: { kind: 'vod', id: d.itemId }, file: r.device ? { downloadId: r.id, device: true } : { downloadId: r.id } };
    }
    return {
      title: d.title,
      subtitle: d.subtitle ?? undefined,
      req: { ...d.request, start } as Download['request'],
      history: { kind: d.kind, itemId: d.itemId, poster: d.poster, data: d.data ?? undefined, portalId: d.portalId },
      file: r.device ? { downloadId: r.id, device: true } : { downloadId: r.id },
      next: rest.length ? () => openFor(rest[0], rest.slice(1)) : undefined,
    };
  };
  const play = (r: Row, siblings: Row[] = []) => player.open(openFor(r, siblings.slice(siblings.indexOf(r) + 1)));

  const deleteServer = (d: Download, onDevice: boolean) =>
    act(async () => {
      const what =
        d.status === 'ready'
          ? `Delete "${d.title}" from the server?${onDevice ? ' The copy on this device stays.' : ''}`
          : d.kind === 'recording' && d.status === 'downloading'
            ? `Stop recording "${d.title}" and delete what was recorded?`
            : `Cancel "${d.title}"?`;
      if (confirm(what)) await downloads.remove(d.id);
    });

  const removeDevice = (c: DeviceCopy) =>
    act(async () => {
      if (confirm(`Remove "${c.title}" from this device?`)) await off.remove(c.id);
    });

  const canSave = off.supported();
  // Recordings can't be retried (the program has aired).
  const failed = offlineOnly ? [] : downloads.items.filter((d) => d.status === 'failed' && d.kind !== 'recording');
  const retryAll = act(async () => {
    for (const d of failed) await downloads.retry(d.id);
  });

  const renderRow = (r: Row, nested: boolean, siblings: Row[] = []) => {
        const d = r.info;
        const s = r.server;
        const saving = off.saving(r.id);
        const saveError = off.error(r.id);
        const playable = isPlayable(r);
        return (
          <li key={r.id} className={`history-row dl-row ${nested ? 'dl-nested' : ''}`}>
            <button className="history-main" onClick={() => play(r, siblings)} disabled={!playable}>
              {!nested && (
                <div className="history-thumb">
                  <Logo src={d.poster} name={d.title} className="poster-pic" />
                </div>
              )}
              <div className="history-text">
                <div className="history-title">{nested ? d.subtitle || d.title : d.title}</div>
                {!nested && d.subtitle && <div className="history-sub">{d.subtitle}</div>}
                <div className="history-meta">
                  {s ? serverStatus(s, downloads.window) : 'Only on this device'}
                  {r.device && <span className="dl-badge">On this device · {fmtBytes(r.device.bytes)}</span>}
                </div>
                {s?.status === 'downloading' && s.progress != null && (
                  <div className="progress">
                    <div style={{ width: `${s.progress * 100}%` }} />
                  </div>
                )}
                {saving && (
                  <div className="history-meta">
                    Saving to this device {saving.total ? pct(saving.loaded / saving.total) : fmtBytes(saving.loaded)}
                    <div className="progress">
                      <div style={{ width: `${saving.total ? (saving.loaded / saving.total) * 100 : 0}%` }} />
                    </div>
                  </div>
                )}
                {saveError && <div className="history-meta dl-err">Couldn't save to this device: {saveError}</div>}
              </div>
            </button>
            <div className="dl-actions">
              {playable && (
                <button className="btn small primary" onClick={() => play(r, siblings)}>
                  <IconPlay width={14} height={14} /> Play
                </button>
              )}
              {s?.waiting && (
                <button className="btn small" onClick={act(() => downloads.start(s.id))}>
                  Start now
                </button>
              )}
              {s?.kind === 'recording' && s.status === 'downloading' && (
                <button className="btn small" onClick={act(() => downloads.stop(s.id))}>
                  Stop
                </button>
              )}
              {s?.status === 'failed' && s.kind !== 'recording' && (
                <button className="btn small" onClick={act(() => downloads.retry(s.id))}>
                  Retry
                </button>
              )}
              {s?.status === 'ready' && !r.device && canSave && !saving && (
                <button className="btn small" onClick={act(() => downloads.saveOffline(s))}>
                  Save offline
                </button>
              )}
              {saving && (
                <button className="btn small" onClick={() => off.cancel(r.id)}>
                  Stop saving
                </button>
              )}
              {s?.status === 'ready' && (
                <a className="btn small" href={`/api/downloads/${encodeURIComponent(s.id)}/file?dl=1`}
                  download
                  // A new tab: in the Home Screen app iOS shows it in an overlay with Done, instead of a dead end.
                  target="_blank"
                  rel="noopener"
                >
                  File
                </a>
              )}
              {r.device && (
                <button className="btn small" onClick={removeDevice(r.device)}>
                  Remove from device
                </button>
              )}
              {s && (
                <button
                  className="icon-btn"
                  aria-label={s.status === 'ready' ? `Delete ${d.title} from the server` : `Cancel ${d.title}`}
                  onClick={deleteServer(s, Boolean(r.device))}
                >
                  <IconClose width={18} height={18} />
                </button>
              )}
            </div>
          </li>
        );
  };


  return (
    <div className="page downloads-page">
      <div className="history-head">
        <h1>Downloads</h1>
        {failed.length > 0 && (
          <button className="btn small" onClick={retryAll}>
            Retry all failed ({failed.length})
          </button>
        )}
      </div>
      <div className="dl-summary">
        {!offlineOnly && downloads.freeBytes != null && (
          <span>
            Server: {fmtBytes(Math.max(0, downloads.freeBytes - downloads.reserveBytes))} available for downloads
            {downloads.reserveBytes > 0 && ` (${fmtBytes(downloads.reserveBytes)} always kept free)`}
          </span>
        )}
        {usage && (
          <span>
            This device: {fmtBytes(usage.usage)} used of {fmtBytes(usage.quota)}
          </span>
        )}
      </div>
      {offlineOnly ? (
        <div className="notice">You're offline. These videos are saved on this device.</div>
      ) : (
        <p className="dl-hint">
          Downloads run on the server (how many at once is in Settings), and a failed try is retried once by itself. Most
          providers allow one stream at a time, so watching something meanwhile may interrupt a download (tap Retry if
          it fails).
          {canSave ? ' When one is ready, tap Save offline to keep a copy on this device for watching without a connection.' : ''}
          {' Recordings of live TV (Record in the TV guide) are listed here too.'}
        </p>
      )}
      {!offlineOnly && cleanupHint(downloads.deleteAfterSaveOffline, downloads.autoDeleteWatchedDays)}
      {error && <div className="notice err">{error}</div>}
      {!offlineOnly && <Following onError={setError} />}

      {!offlineOnly && downloads.isLoading ? (
        <Spinner />
      ) : !offlineOnly && downloads.error && !rows.length ? (
        <Empty>{downloads.error.message}</Empty>
      ) : !rows.length ? (
        <Empty>{offlineOnly ? 'Nothing is saved on this device.' : 'Use Download on a movie or episode, or Record on a program in the TV guide, to save it here.'}</Empty>
      ) : (
        <ul className="history-list">
          {entries.map((e) => {
            if ('row' in e) return renderRow(e.row, false);
            const { show } = e;
            const isOpen = open.has(show.key);
            const n = show.rows.length;
            const size = show.rows.reduce((t, r) => t + (r.device?.bytes ?? (r.server?.status === 'ready' ? (r.server.bytes ?? 0) : 0)), 0);
            const running = show.rows.filter((r) => r.server?.status === 'queued' || r.server?.status === 'downloading').length;
            const failed = show.rows.filter((r) => r.server?.status === 'failed').length;
            const onDevice = show.rows.filter((r) => r.device).length;
            const meta = [
              `${n} episode${n === 1 ? '' : 's'}`,
              size ? fmtBytes(size) : null,
              running ? `${running} downloading` : null,
              failed ? `${failed} failed` : null,
              onDevice ? `${onDevice} on this device` : null,
            ].filter(Boolean);
            return (
              <li key={show.key} className={`dl-show ${isOpen ? 'open' : ''}`}>
                <button className="history-row history-main dl-show-head" aria-expanded={isOpen} onClick={() => toggle(show.key)}>
                  <div className="history-thumb">
                    <Logo src={show.poster} name={show.title} className="poster-pic" />
                  </div>
                  <div className="history-text">
                    <div className="history-title">{show.title}</div>
                    <div className="history-meta">{meta.join(' · ')}</div>
                  </div>
                  <IconDown width={18} height={18} className="dl-chevron" />
                </button>
                {isOpen && <ul className="history-list dl-episodes">{show.rows.map((r) => renderRow(r, true, show.rows))}</ul>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

const ago = (sec: number) => {
  const min = Math.max(0, Math.round((Date.now() / 1000 - sec) / 60));
  return min < 60 ? `${min} min ago` : min < 48 * 60 ? `${Math.round(min / 60)} h ago` : `${Math.round(min / 1440)} days ago`;
};

/** Followed shows: their new episodes download by themselves. */
function Following({ onError }: { onError: (msg: string | null) => void }) {
  const follows = useFollows();
  const [note, setNote] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  if (!follows.items.length) return null;
  const check = async () => {
    onError(null);
    setNote(null);
    setChecking(true);
    try {
      const n = await follows.check();
      setNote(n ? `Queued ${n} new episode${n === 1 ? '' : 's'}.` : 'No new episodes.');
    } catch (err: any) {
      onError(err.message);
    } finally {
      setChecking(false);
    }
  };
  const unfollow = (f: Follow) => async () => {
    onError(null);
    if (!confirm(`Stop downloading new episodes of "${f.title}"?`)) return;
    await follows.unfollow(f).catch((err: Error) => onError(err.message));
  };
  return (
    <section className="dl-following">
      <div className="dl-following-head">
        <h2>Auto-downloading new episodes</h2>
        <button className="btn small" onClick={check} disabled={checking}>
          {checking ? 'Checking…' : 'Check now'}
        </button>
      </div>
      {note && <p className="dl-hint">{note}</p>}
      <ul className="dl-follow-list">
        {follows.items.map((f) => (
          <li key={`${f.portalId}:${f.kind}:${f.seriesId}`} className="dl-follow">
            <span className="dl-follow-title">{f.title}</span>
            <span className="dl-follow-meta">
              {f.error ? <span className="dl-err">Last check failed: {f.error}</span> : f.checkedAt ? `checked ${ago(f.checkedAt)}` : 'not checked yet'}
            </span>
            <button className="icon-btn" aria-label={`Stop following ${f.title}`} onClick={unfollow(f)}>
              <IconClose width={16} height={16} />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
