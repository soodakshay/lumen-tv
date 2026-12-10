import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { usePlayer } from '../components/PlayerOverlay';
import { Empty, Logo, Sheet, Spinner } from '../components/ui';
import { useDownloads } from '../downloads';
import { fmtTime, useLocalStorage, useMediaQuery, useNow } from '../hooks';
import { usePortal } from '../state';
import type { Channel, Program } from '../types';
import { useChannels, useLiveGroups } from './LivePage';

const HOUR_PX = 260;
const ROW_H = 60;
const HEAD_H = 36;
const HOURS = 12;
const BLOCK = 40;

const floorHalfHour = (t: number) => Math.floor(t / 1800) * 1800;

export function GuidePage() {
  const { pid } = usePortal();
  const player = usePlayer();
  const now = useNow(30_000);
  const groups = useLiveGroups(pid);
  const [cat, setCat] = useLocalStorage<string>(`lumen.guide.cat.${pid}`, 'all');
  const channels = useChannels(pid, cat);
  const list = channels.data ?? [];
  const narrow = useMediaQuery('(max-width: 700px)');
  const chW = narrow ? 96 : 200;

  const [winStart, setWinStart] = useState(() => floorHalfHour(Date.now() / 1000) - 2 * 3600);
  const winEnd = winStart + HOURS * 3600;
  const x = (t: number) => chW + ((t - winStart) / 3600) * HOUR_PX;

  const scrollRef = useRef<HTMLDivElement>(null);
  const rv = useVirtualizer({
    count: list.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_H,
    overscan: 6,
    paddingStart: HEAD_H,
  });

  // Fetch programs in blocks of channels as rows scroll into view.
  const [epg, setEpg] = useState<Record<string, Program[]>>({});
  const loaded = useRef(new Set<number>());
  const epgKey = `${pid}|${cat}|${winStart}|${list.length}`;
  const keyRef = useRef(epgKey);
  useEffect(() => {
    keyRef.current = epgKey;
    loaded.current = new Set();
    setEpg({});
  }, [epgKey]);

  const items = rv.getVirtualItems();
  const firstBlock = Math.floor((items[0]?.index ?? 0) / BLOCK);
  const lastBlock = Math.floor((items[items.length - 1]?.index ?? 0) / BLOCK);
  useEffect(() => {
    if (!list.length) return;
    for (let b = firstBlock; b <= lastBlock; b++) {
      if (loaded.current.has(b)) continue;
      loaded.current.add(b);
      const ids = list.slice(b * BLOCK, (b + 1) * BLOCK).map((c) => encodeURIComponent(c.id));
      const key = epgKey;
      api<Record<string, Program[]>>(`/api/p/${pid}/epg?from=${winStart}&to=${winEnd}&channels=${ids.join(',')}`)
        .then((data) => key === keyRef.current && setEpg((prev) => ({ ...prev, ...data })))
        .catch(() => loaded.current.delete(b));
    }
  }, [firstBlock, lastBlock, epgKey, list, pid, winStart, winEnd]);

  // Start scrolled to "now".
  useEffect(() => {
    const el = scrollRef.current;
    if (el && list.length) el.scrollLeft = Math.max(0, x(Date.now() / 1000) - chW - 80);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [winStart, list.length > 0, chW]);

  const ticks = useMemo(() => Array.from({ length: HOURS * 2 }, (_, i) => winStart + i * 1800), [winStart]);
  const [selected, setSelected] = useState<{ channel: Channel; program: Program } | null>(null);

  const playLive = (ch: Channel) =>
    player.open({
      title: ch.name,
      subtitle: ch.now_title ?? undefined,
      req: { kind: 'live', id: ch.id },
      history: { kind: 'live', itemId: ch.id, poster: ch.logo },
    });

  return (
    <div className="guide">
      <div className="guide-toolbar">
        <select value={cat} onChange={(e) => setCat(e.target.value)} className="select">
          {groups.map((g) => (
            <option key={g.id} value={g.id}>
              {g.title}
            </option>
          ))}
        </select>
        <div className="guide-nav">
          <button className="btn" onClick={() => setWinStart(winStart - 6 * 3600)}>
            ‹ Earlier
          </button>
          <button className="btn" onClick={() => setWinStart(floorHalfHour(Date.now() / 1000) - 2 * 3600)}>
            Now
          </button>
          <button className="btn" onClick={() => setWinStart(winStart + 6 * 3600)}>
            Later ›
          </button>
        </div>
        <div className="guide-day">
          {new Date(winStart * 1000).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}
        </div>
      </div>

      {channels.isLoading ? (
        <Spinner />
      ) : !list.length ? (
        <Empty>No channels in this group.</Empty>
      ) : (
        <div className="guide-scroll" ref={scrollRef}>
          <div className="guide-canvas" style={{ width: x(winEnd), height: rv.getTotalSize() }}>
            <div className="guide-head" style={{ width: x(winEnd), height: HEAD_H }}>
              <div className="guide-corner" style={{ width: chW }} />
              {ticks.map((t) => (
                <div key={t} className="guide-tick" style={{ left: x(t) }}>
                  {fmtTime(t)}
                </div>
              ))}
            </div>

            {now >= winStart && now <= winEnd && <div className="guide-now" style={{ left: x(now), top: HEAD_H }} />}

            {items.map((v) => {
              const ch = list[v.index];
              const programs = epg[ch.id] ?? [];
              return (
                <div key={ch.id} className="guide-row" style={{ top: v.start, height: ROW_H, width: x(winEnd) }}>
                  <button className="guide-ch" style={{ width: chW }} onClick={() => playLive(ch)}>
                    <Logo src={ch.logo} name={ch.name} />
                    {!narrow && (
                      <span className="guide-ch-name">
                        <span className="ch-num">{ch.number ?? ''}</span> {ch.name}
                      </span>
                    )}
                  </button>
                  {programs.length === 0 && (
                    <div className="guide-prog empty-prog" style={{ left: chW, width: x(winEnd) - chW - 2 }} onClick={() => playLive(ch)}>
                      {ch.name}
                    </div>
                  )}
                  {programs.map((p) => {
                    const left = x(Math.max(p.start, winStart));
                    const width = x(Math.min(p.stop, winEnd)) - left - 2;
                    if (width < 3) return null;
                    const state = p.stop <= now ? 'past' : p.start <= now ? 'now' : '';
                    return (
                      <div
                        key={p.start}
                        className={`guide-prog ${state}`}
                        style={{ left, width }}
                        onClick={() => setSelected({ channel: ch, program: p })}
                        title={p.title ?? ''}
                      >
                        <div className="gp-title">{p.title}</div>
                        <div className="gp-time">
                          {fmtTime(p.start)} – {fmtTime(p.stop)}
                        </div>
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {selected && (
        <ProgramSheet
          channel={selected.channel}
          program={selected.program}
          onClose={() => setSelected(null)}
          onLive={() => {
            setSelected(null);
            playLive(selected.channel);
          }}
        />
      )}
    </div>
  );
}

/** Recordings start a minute early and end two minutes late (guide times are rarely exact). */
export const RECORD_BEFORE_S = 60;
export const RECORD_AFTER_S = 120;

/** Record (or the recording's state) for a program that hasn't ended. */
function RecordButton({ channel, program }: { channel: Channel; program: Program }) {
  const { pid } = usePortal();
  const downloads = useDownloads();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = program.start - RECORD_BEFORE_S;
  const end = program.stop + RECORD_AFTER_S;
  const existing = downloads.items.find(
    (d) =>
      d.kind === 'recording' &&
      d.portalId === pid &&
      d.status !== 'failed' &&
      (d.request as { id?: unknown }).id === channel.id &&
      (d.startAt ?? 0) <= Math.max(start, d.createdAt) &&
      (d.endAt ?? 0) >= end,
  );
  const run = (fn: () => Promise<unknown>) => async () => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  const record = run(() =>
    downloads.record(pid, {
      channelId: channel.id,
      start,
      end,
      title: program.title || channel.name,
      subtitle: `${channel.name} · ${new Date(program.start * 1000).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}, ${fmtTime(program.start)}`,
      poster: channel.logo,
    }),
  );
  return (
    <>
      {!existing ? (
        <button className="btn" onClick={record} disabled={busy}>
          <span className="rec-dot" aria-hidden="true" /> Record
        </button>
      ) : existing.status === 'scheduled' ? (
        <>
          <span className="rec-state">
            <span className="rec-dot" aria-hidden="true" /> Recording scheduled
          </span>
          <button className="btn" onClick={run(() => downloads.stop(existing.id))} disabled={busy}>
            Cancel recording
          </button>
        </>
      ) : (
        <span className="rec-state">
          <span className="rec-dot live" aria-hidden="true" /> {existing.status === 'ready' ? 'Recorded (in Downloads)' : 'Recording now (in Downloads)'}
        </span>
      )}
      {error && <div className="notice err">{error}</div>}
    </>
  );
}

function ProgramSheet({ channel, program, onClose, onLive }: { channel: Channel; program: Program; onClose: () => void; onLive: () => void }) {
  const player = usePlayer();
  const now = Date.now() / 1000;
  const isNow = program.start <= now && program.stop > now;
  const isPast = program.stop <= now;
  const archiveLimit = now - (channel.archive_hours ?? 24 * 7) * 3600;
  const canCatchup = Boolean(channel.archive && program.program_id && program.start < now && program.start > archiveLimit);

  const catchup = () => {
    onClose();
    player.open({
      title: program.title ?? channel.name,
      subtitle: `${channel.name} · ${fmtTime(program.start)} – ${fmtTime(program.stop)}`,
      req: { kind: 'catchup', channelId: channel.id, programId: program.program_id! },
    });
  };

  return (
    <Sheet onClose={onClose}>
      <div className="program-sheet">
        <div className="ps-channel">
          <Logo src={channel.logo} name={channel.name} />
          {channel.name}
        </div>
        <h2>{program.title}</h2>
        <div className="ps-time">
          {new Date(program.start * 1000).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} ·{' '}
          {fmtTime(program.start)} – {fmtTime(program.stop)}
        </div>
        {program.descr && <p>{program.descr}</p>}
        <div className="actions">
          {isNow && (
            <button className="btn primary" onClick={onLive}>
              Watch live
            </button>
          )}
          {canCatchup && (
            <button className={`btn ${isPast ? 'primary' : ''}`} onClick={catchup}>
              {isPast ? 'Watch (catch-up)' : 'Watch from start'}
            </button>
          )}
          {!isNow && !canCatchup && (
            <button className="btn" onClick={onLive}>
              Watch channel
            </button>
          )}
          {!isPast && <RecordButton channel={channel} program={program} />}
        </div>
      </div>
    </Sheet>
  );
}
