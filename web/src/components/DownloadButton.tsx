import { useState } from 'react';
import { useDownloads, type NewDownload } from '../downloads';
import { useOffline } from '../offline';
import type { Download } from '../types';
import { IconDownload } from './Icons';

const pct = (n: number) => `${Math.round(n * 100)}%`;

/** Where a title stands: on this device, on the server (any status), or nowhere yet. */
export function useDownloadState(pid: number, kind: Download['kind'], itemId: string) {
  const downloads = useDownloads();
  const off = useOffline();
  const server = downloads.find(pid, kind, itemId);
  const device = off.find(pid, kind, itemId);
  /** What to play instead of streaming from the portal, if anything. */
  const file = device ? { downloadId: device.id, device: true } : server?.status === 'ready' ? { downloadId: server.id } : undefined;
  return { downloads, off, server, device, file };
}

/**
 * One button that walks a title through Download → Downloading n% → Save offline → Saving n% → Offline.
 * `compact` renders an icon-sized button (episode rows).
 */
export function DownloadButton({ pid, item, compact }: { pid: number; item: NewDownload & { kind: Download['kind'] }; compact?: boolean }) {
  const { downloads, off, server, device } = useDownloadState(pid, item.kind, item.itemId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const saving = server ? off.saving(server.id) : undefined;
  const saveError = server ? off.error(server.id) : undefined;

  const run = (fn: () => Promise<unknown>) => async () => {
    setError(null);
    setBusy(true);
    try {
      await fn();
    } catch (err: any) {
      setError(err.message || 'Download failed');
    } finally {
      setBusy(false);
    }
  };
  const { kind: _kind, ...body } = item;

  let label: string;
  let short: string;
  let action: (() => void) | null = null;
  let state = 'none';
  if (device) {
    [label, short, state] = ['Saved offline', '✓', 'offline'];
  } else if (saving) {
    [label, short, state] = [`Saving ${saving.total ? pct(saving.loaded / saving.total) : '…'}`, saving.total ? pct(saving.loaded / saving.total) : '…', 'saving'];
    action = () => off.cancel(server!.id);
  } else if (server?.status === 'ready') {
    if (off.supported()) {
      [label, short, state] = ['Save offline', '↓', 'ready'];
      action = () => {
        setError(null);
        downloads.saveOffline(server).catch((err: Error) => setError(err.message || 'Could not delete the server copy'));
      };
    } else {
      [label, short, state] = ['Downloaded', '✓', 'ready'];
    }
  } else if (server?.status === 'downloading') {
    const p = server.progress != null ? pct(server.progress) : '';
    [label, short, state] = [`Downloading ${p || '…'}`.trim(), p || '…', 'running'];
  } else if (server?.status === 'queued') {
    [label, short, state] = ['Queued', '…', 'running'];
  } else if (server?.status === 'failed') {
    [label, short, state] = ['Retry download', '!', 'failed'];
    action = run(() => downloads.retry(server.id));
  } else {
    [label, short] = ['Download', ''];
    action = run(() => downloads.add(pid, body));
  }

  const message = error ?? saveError ?? (server?.status === 'failed' ? server.error : null);
  const title = saving ? 'Saving to this device. Tap to cancel.' : (message ?? label);

  if (compact) {
    return (
      <button
        className={`btn icon dl-btn dl-${state}`}
        aria-label={`${label}: ${item.subtitle ?? item.title}`}
        title={title}
        onClick={action ?? undefined}
        disabled={busy || !action}
      >
        {short && state !== 'none' ? <span className="dl-short">{short}</span> : <IconDownload width={16} height={16} />}
      </button>
    );
  }
  return (
    <>
      <button className={`btn dl-btn dl-${state}`} onClick={action ?? undefined} disabled={busy || !action} title={title}>
        <IconDownload width={16} height={16} /> {label}
      </button>
      {message && <div className="notice err dl-error">{message}</div>}
    </>
  );
}
