import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { ChannelList } from '../components/ChannelList';
import { IconClose, IconDown, IconExpand, IconHistory, IconList, IconStar, IconUp } from '../components/Icons';
import { CastButtons } from '../components/CastButtons';
import { VideoPlayer } from '../components/VideoPlayer';
import { Empty, GroupList, Logo, Progress, Spinner, type Group } from '../components/ui';
import { fmtTime, useFavorites, useLocalStorage } from '../hooks';
import { usePortal } from '../state';
import type { Category, Channel, PlayResult, Program } from '../types';

export function useLiveGroups(pid: number): Group[] {
  const cats = useQuery({
    queryKey: ['live-cats', pid],
    queryFn: () => api<Category[]>(`/api/p/${pid}/live/categories`),
    enabled: pid > 0,
  });
  return useMemo(
    () => [
      { id: 'fav', title: 'Favorites', icon: <IconStar width={16} height={16} /> },
      { id: 'recent', title: 'Recent', icon: <IconHistory width={16} height={16} /> },
      { id: 'all', title: 'All channels', icon: <IconList width={16} height={16} /> },
      ...(cats.data ?? []).filter((c) => !c.hidden).map((c) => ({ id: c.id, title: c.title, count: c.count })),
    ],
    [cats.data],
  );
}

export function useChannels(pid: number, category: string) {
  return useQuery({
    queryKey: ['channels', pid, category],
    queryFn: () => api<Channel[]>(`/api/p/${pid}/live/channels?category=${encodeURIComponent(category)}`),
    enabled: pid > 0,
    refetchInterval: 60_000,
  });
}


export function LivePage() {
  const { pid } = usePortal();
  const qc = useQueryClient();
  const groups = useLiveGroups(pid);
  const [cat, setCat] = useLocalStorage<string>(`lumen.live.cat.${pid}`, 'all');
  const channels = useChannels(pid, cat);
  const favs = useFavorites(pid, 'live');
  const [lastChannel, setLastChannel] = useLocalStorage<Channel | null>(`lumen.live.last.${pid}`, null);
  const [current, setCurrent] = useState<Channel | null>(null);
  const [source, setSource] = useState<PlayResult | null>(null);
  const [playError, setPlayError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  /**
   * Fullscreen is the app's own full-viewport player (works on iPhone, where only a bare <video>
   * may use the Fullscreen API and our channel controls would be lost). Where the browser allows
   * it (iPad, desktop) we also ask for real fullscreen on the player box.
   */
  const [full, setFull] = useState(false);
  const reqId = useRef(0);
  const list = channels.data ?? [];

  const play = useCallback(
    async (ch: Channel) => {
      // Calling play() inside the tap keeps iOS from blocking the async start that follows.
      videoRef.current?.play().catch(() => {});
      const id = ++reqId.current;
      setCurrent(ch);
      setLastChannel(ch);
      setSource(null);
      setPlayError(null);
      try {
        const r = await api<PlayResult>(`/api/p/${pid}/play`, { method: 'POST', json: { kind: 'live', id: ch.id } });
        if (id !== reqId.current) return;
        setSource(r);
        api(`/api/p/${pid}/history`, { method: 'PUT', json: { kind: 'live', itemId: ch.id, title: ch.name, poster: ch.logo } })
          .then(() => qc.invalidateQueries({ queryKey: ['channels', pid, 'recent'] }))
          .catch(() => {});
      } catch (e: any) {
        if (id === reqId.current) setPlayError(e.message);
      }
    },
    [pid, qc, setLastChannel],
  );

  const zap = useCallback(
    (dir: 1 | -1) => {
      if (!list.length) return;
      const i = current ? list.findIndex((c) => c.id === current.id) : -1;
      play(list[(i + dir + list.length) % list.length]);
    },
    [list, current, play],
  );

  const toggleFull = useCallback(() => {
    if (full) {
      setFull(false);
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      return;
    }
    setFull(true);
    const box = boxRef.current;
    if (box?.requestFullscreen && document.fullscreenEnabled) box.requestFullscreen().catch(() => {});
  }, [full]);

  // Leaving real fullscreen (Esc / system gesture) also leaves our fullscreen mode.
  useEffect(() => {
    const onChange = () => !document.fullscreenElement && setFull(false);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === 'INPUT') return;
      if (e.key === 'PageUp' || e.key === '+' || (full && e.key === 'ArrowUp')) zap(-1);
      else if (e.key === 'PageDown' || e.key === '-' || (full && e.key === 'ArrowDown')) zap(1);
      else if (e.key === 'f') toggleFull();
      else if (e.key === 'Escape' && full) setFull(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [zap, toggleFull, full]);

  const shown = current ?? lastChannel;

  return (
    <div className="live">
      <GroupList groups={groups} active={cat} onSelect={setCat} />

      <section className="live-channels">
        {channels.isLoading ? (
          <Spinner />
        ) : list.length ? (
          <ChannelList
            channels={list}
            currentId={current?.id ?? null}
            favIds={favs.ids}
            onSelect={play}
            onToggleFav={(ch) => favs.toggle({ id: ch.id, name: ch.name, poster: ch.logo })}
          />
        ) : (
          <Empty>
            {cat === 'fav' ? 'Tap ☆ on a channel to add it here.' : cat === 'recent' ? 'Channels you watch show up here.' : 'No channels in this group.'}
          </Empty>
        )}
      </section>

      <section className={`live-preview ${full ? 'is-full' : ''}`}>
        <div className="player-box" ref={boxRef}>
          {full && shown && (
            <div className="full-info">
              {shown.number ? `${shown.number} · ` : ''}
              {shown.name}
            </div>
          )}
          <VideoPlayer source={source} videoRef={videoRef} live onRetry={current ? () => play(current) : undefined}>
            {!current && (
              <div className="video-idle">
                {lastChannel ? (
                  <button className="btn primary" onClick={() => play(lastChannel)}>
                    Resume {lastChannel.name}
                  </button>
                ) : (
                  'Pick a channel'
                )}
              </div>
            )}
            {playError && <div className="video-error">{playError}</div>}
          </VideoPlayer>
          <div className="zap">
            <button className="icon-btn" onClick={() => zap(-1)} aria-label="Previous channel">
              <IconUp />
            </button>
            <button className="icon-btn" onClick={() => zap(1)} aria-label="Next channel">
              <IconDown />
            </button>
            <CastButtons videoRef={videoRef} />
            <button className="icon-btn" onClick={toggleFull} aria-label={full ? 'Exit fullscreen' : 'Fullscreen'}>
              {full ? <IconClose /> : <IconExpand />}
            </button>
          </div>
        </div>
        {shown && <NowNext pid={pid} channel={shown} />}
      </section>
    </div>
  );
}

function NowNext({ pid, channel }: { pid: number; channel: Channel }) {
  const epg = useQuery({
    queryKey: ['ch-epg', pid, channel.id],
    queryFn: () => api<Program[]>(`/api/p/${pid}/live/channels/${encodeURIComponent(channel.id)}/epg`),
    refetchInterval: 120_000,
  });
  const now = Math.floor(Date.now() / 1000);
  const programs = (epg.data ?? []).filter((p) => p.stop > now);
  const [cur, ...next] = programs;
  return (
    <div className="now-next">
      <div className="nn-head">
        <Logo src={channel.logo} name={channel.name} className="logo logo-lg" />
        <div className="nn-text">
          <div className="nn-channel">
            {channel.number ? `${channel.number} · ` : ''}
            {channel.name}
          </div>
          {cur ? (
            <>
              <div className="nn-title">{cur.title}</div>
              <div className="nn-time">
                {fmtTime(cur.start)} – {fmtTime(cur.stop)}
              </div>
              <Progress start={cur.start} stop={cur.stop} />
            </>
          ) : (
            <div className="nn-time">{epg.isLoading ? 'Loading guide…' : 'No program information'}</div>
          )}
        </div>
      </div>
      {cur?.descr && <p className="nn-descr">{cur.descr}</p>}
      {next.length > 0 && (
        <ul className="nn-list">
          {next.slice(0, 5).map((p) => (
            <li key={p.start}>
              <span className="nn-at">{fmtTime(p.start)}</span>
              {p.title}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
