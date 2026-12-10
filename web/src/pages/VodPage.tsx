import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, parseJson } from '../api';
import { DownloadButton, useDownloadState } from '../components/DownloadButton';
import { useDownloads } from '../downloads';
import { useFollows } from '../follows';
import { useOffline } from '../offline';
import { IconDownload, IconHistory, IconPlay, IconSearch, IconStar } from '../components/Icons';
import { usePlayer, type OpenPlayer } from '../components/PlayerOverlay';
import { Empty, GroupList, Logo, Sheet, Spinner, type Group } from '../components/ui';
import { fmtDuration, useDebounced, useFavorites, useHistory, useLocalStorage } from '../hooks';
import { usePortal } from '../state';
import type { Category, Season, VodItem, VodKind } from '../types';

const PAGE = 90;

export function VodPage({ kind }: { kind: VodKind }) {
  const { pid } = usePortal();
  const cats = useQuery({
    queryKey: ['vod-cats', pid, kind],
    queryFn: () => api<Category[]>(`/api/p/${pid}/${kind}/categories`),
    enabled: pid > 0,
  });
  const groups: Group[] = useMemo(
    () => [
      { id: '__continue', title: 'Continue watching', icon: <IconHistory width={16} height={16} /> },
      { id: '__fav', title: 'Favorites', icon: <IconStar width={16} height={16} /> },
      ...(cats.data ?? []).filter((c) => !c.hidden).map((c) => ({ id: c.id, title: c.title, count: c.count })),
    ],
    [cats.data],
  );
  const [stored, setCat] = useLocalStorage<string | null>(`lumen.${kind}.cat.${pid}`, null);
  const cat = stored ?? groups[2]?.id ?? '__fav';
  const [query, setQuery] = useState('');
  const q = useDebounced(query.trim(), 350);
  const [selected, setSelected] = useState<VodItem | null>(null);

  return (
    <div className="vod">
      <GroupList groups={groups} active={cat} onSelect={(id) => setCat(id)} />
      <section className="vod-main">
        {!cat.startsWith('__') && (
          <div className="vod-search">
            <IconSearch width={18} height={18} />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter this category" />
          </div>
        )}
        {cat === '__continue' ? (
          <ContinueGrid pid={pid} kind={kind} onSelect={setSelected} />
        ) : cat === '__fav' ? (
          <FavoritesGrid pid={pid} kind={kind} onSelect={setSelected} />
        ) : (
          <CategoryGrid pid={pid} kind={kind} category={cat} q={q} onSelect={setSelected} />
        )}
      </section>
      {selected && <VodDetail kind={kind} item={selected} onClose={() => setSelected(null)} />}
    </div>
  );
}

function CategoryGrid({ pid, kind, category, q, onSelect }: { pid: number; kind: VodKind; category: string; q: string; onSelect: (i: VodItem) => void }) {
  const query = useInfiniteQuery({
    queryKey: ['vod-items', pid, kind, category, q],
    initialPageParam: 0,
    queryFn: ({ pageParam }) =>
      api<{ items: VodItem[]; total: number; complete: boolean }>(
        `/api/p/${pid}/${kind}/items?category=${encodeURIComponent(category)}&offset=${pageParam}&limit=${PAGE}${q ? `&q=${encodeURIComponent(q)}` : ''}`,
      ),
    getNextPageParam: (last, all) => {
      const loaded = all.reduce((n, p) => n + p.items.length, 0);
      return last.items.length > 0 && loaded < (last.total ?? 0) ? loaded : undefined;
    },
  });
  const items = useMemo(() => query.data?.pages.flatMap((p) => p.items) ?? [], [query.data]);
  if (query.isLoading) return <Spinner label="Loading from portal…" />;
  if (query.error) return <Empty>{(query.error as Error).message}</Empty>;
  if (!items.length) return <Empty>{q ? 'No matches.' : 'This category is empty.'}</Empty>;
  return (
    <PosterGrid
      items={items}
      onSelect={onSelect}
      onEnd={() => query.hasNextPage && !query.isFetchingNextPage && query.fetchNextPage()}
    />
  );
}

function FavoritesGrid({ pid, kind, onSelect }: { pid: number; kind: VodKind; onSelect: (i: VodItem) => void }) {
  const favs = useFavorites(pid, kind);
  const items: VodItem[] = favs.list.map((f) => ({ id: f.id, name: f.name ?? '', poster: f.poster }));
  if (!items.length) return <Empty>Tap ☆ on a title to add it here.</Empty>;
  return <PosterGrid items={items} onSelect={onSelect} />;
}

function ContinueGrid({ pid, kind, onSelect }: { pid: number; kind: VodKind; onSelect: (i: VodItem) => void }) {
  const hist = useHistory(pid, kind === 'vod' ? 'vod' : 'episode');
  const items = useMemo(() => {
    const out: (VodItem & { progress?: number })[] = [];
    const seen = new Set<string>();
    for (const h of hist.data ?? []) {
      if (kind === 'vod') {
        if (h.duration && h.position / h.duration > 0.95) continue;
        out.push({ id: h.id, name: h.name ?? '', poster: h.poster, progress: h.duration ? h.position / h.duration : 0 });
      } else {
        const d = parseJson<{ seriesId?: string; seriesKind?: string; seriesName?: string }>(h.data, {});
        if (!d.seriesId || d.seriesKind !== kind || seen.has(d.seriesId)) continue;
        seen.add(d.seriesId);
        out.push({ id: d.seriesId, name: d.seriesName ?? h.name ?? '', poster: h.poster });
      }
    }
    return out;
  }, [hist.data, kind]);
  if (hist.isLoading) return <Spinner />;
  if (!items.length) return <Empty>Nothing in progress yet.</Empty>;
  return <PosterGrid items={items} onSelect={onSelect} />;
}

function PosterGrid({ items, onSelect, onEnd }: { items: (VodItem & { progress?: number })[]; onSelect: (i: VodItem) => void; onEnd?: () => void }) {
  const parentRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = parentRef.current!; // the scroll div is always rendered
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // Posters grow with the screen: two big columns on phones, more (still large) columns on tablets/desktops.
  const gap = width < 500 ? 10 : 14;
  const target = width < 500 ? 150 : width < 900 ? 170 : 190;
  const cols = Math.max(2, Math.floor((width + gap) / target));
  const cardW = width ? (width - gap * (cols - 1)) / cols : 120;
  const rowH = cardW * 1.5 + 44;
  const rows = Math.ceil(items.length / cols);
  const rv = useVirtualizer({ count: rows, getScrollElement: () => parentRef.current, estimateSize: () => rowH, overscan: 3 });
  useEffect(() => rv.measure(), [rowH, rv]);

  const virtual = rv.getVirtualItems();
  const lastRow = virtual[virtual.length - 1]?.index ?? 0;
  useEffect(() => {
    if (onEnd && rows && lastRow >= rows - 3) onEnd();
  }, [lastRow, rows, onEnd]);

  return (
    <div className="poster-scroll" ref={parentRef}>
      <div style={{ height: rv.getTotalSize(), position: 'relative' }}>
        {width > 0 &&
          virtual.map((v) => (
            <div
              key={v.index}
              className="poster-row"
              style={{ transform: `translateY(${v.start}px)`, gap, gridTemplateColumns: `repeat(${cols}, 1fr)` }}
            >
              {items.slice(v.index * cols, v.index * cols + cols).map((it) => (
                <button key={it.id} className="poster" onClick={() => onSelect(it)}>
                  <div className="poster-img" style={{ height: cardW * 1.5 }}>
                    <Logo src={it.poster} name={it.name} className="poster-pic" />
                    {/* Portals send "0" for unrated titles: only show real ratings. */}
                    {Number(it.rating) > 0 && <span className="poster-rating">★ {it.rating}</span>}
                    {it.progress ? (
                      <div className="progress poster-progress">
                        <div style={{ width: `${it.progress * 100}%` }} />
                      </div>
                    ) : null}
                  </div>
                  <div className="poster-name">{it.name}</div>
                  {it.year && <div className="poster-year">{it.year}</div>}
                </button>
              ))}
            </div>
          ))}
      </div>
    </div>
  );
}

export function VodDetail({ kind, item, onClose }: { kind: VodKind; item: VodItem; onClose: () => void }) {
  const { pid } = usePortal();
  const player = usePlayer();
  const favs = useFavorites(pid, kind);
  const dl = useDownloadState(pid, 'vod', item.id);
  const detail = useQuery({
    queryKey: ['vod-item', pid, kind, item.id],
    queryFn: () => api<VodItem>(`/api/p/${pid}/${kind}/items/${encodeURIComponent(item.id)}`),
  });
  const d = { ...item, ...detail.data };
  const extra = parseJson<{ series?: number[]; isSeries?: boolean }>(d.extra, {});
  const isSeries = kind === 'series' || Boolean(extra.series?.length) || Boolean(extra.isSeries);
  const history = useHistory(pid, 'vod');
  const resume = history.data?.find((h) => h.id === item.id);
  const canResume = resume && resume.position > 30 && (!resume.duration || resume.position / resume.duration < 0.95);
  const fav = favs.ids.has(item.id);

  const playMovie = (start = 0) => {
    onClose();
    player.open({
      title: d.name,
      subtitle: [d.year, d.genres].filter(Boolean).join(' · ') || undefined,
      req: { kind: 'vod', id: d.id, start },
      history: { kind: 'vod', itemId: d.id, poster: d.poster },
      // Downloaded: play the file (no portal needed; works offline when it's on this device).
      file: dl.file,
    });
  };

  return (
    <Sheet onClose={onClose} wide>
      <div className="vod-detail">
        <div className="vd-poster">
          <Logo src={d.poster} name={d.name} className="poster-pic" />
        </div>
        <div className="vd-info">
          <h2>{d.name}</h2>
          {d.o_name && d.o_name !== d.name && <div className="vd-oname">{d.o_name}</div>}
          <div className="vd-meta">
            {[d.year, d.duration && !isSeries ? `${d.duration} min` : null, d.genres, Number(d.rating) > 0 ? `★ ${d.rating}` : null]
              .filter(Boolean)
              .join(' · ')}
          </div>
          <div className="actions">
            {!isSeries && (
              <>
                <button className="btn primary" onClick={() => playMovie(canResume ? resume!.position : 0)}>
                  <IconPlay width={16} height={16} /> {canResume ? `Resume ${fmtDuration(resume!.position)}` : 'Play'}
                </button>
                {canResume && (
                  <button className="btn" onClick={() => playMovie(0)}>
                    Start over
                  </button>
                )}
                <DownloadButton
                  pid={pid}
                  item={{
                    kind: 'vod',
                    request: { kind: 'vod', id: d.id },
                    itemId: d.id,
                    title: d.name,
                    subtitle: [d.year, d.genres].filter(Boolean).join(' · ') || null,
                    poster: d.poster,
                  }}
                />
              </>
            )}
            <button className={`btn ${fav ? 'on' : ''}`} onClick={() => favs.toggle({ id: d.id, name: d.name, poster: d.poster })}>
              <IconStar filled={fav} width={16} height={16} /> {fav ? 'Favorited' : 'Favorite'}
            </button>
          </div>
          {d.description && <p className="vd-descr">{d.description}</p>}
          {d.director && (
            <div className="vd-credit">
              <b>Director</b> {d.director}
            </div>
          )}
          {d.actors && (
            <div className="vd-credit">
              <b>Cast</b> {d.actors}
            </div>
          )}
        </div>
      </div>
      {isSeries && <Episodes kind={kind} item={d} onPlay={onClose} />}
    </Sheet>
  );
}

function Episodes({ kind, item, onPlay }: { kind: VodKind; item: VodItem; onPlay: () => void }) {
  const { pid } = usePortal();
  const player = usePlayer();
  const seasons = useQuery({
    queryKey: ['seasons', pid, kind, item.id],
    queryFn: () => api<Season[]>(`/api/p/${pid}/${kind}/items/${encodeURIComponent(item.id)}/seasons`),
  });
  const history = useHistory(pid, 'episode', `${item.id}:`);
  const progress = useMemo(() => new Map((history.data ?? []).map((h) => [h.id, h])), [history.data]);
  const [active, setActive] = useState<string | null>(null);
  const [seasonBusy, setSeasonBusy] = useState(false);
  const [seasonError, setSeasonError] = useState<string | null>(null);
  const downloads = useDownloads();
  const off = useOffline();
  const follows = useFollows();
  const following = follows.find(pid, kind, item.id);
  const toggleFollow = async () => {
    setSeasonError(null);
    setSeasonBusy(true);
    try {
      if (following) await follows.unfollow(following);
      else await follows.follow(pid, { kind, seriesId: item.id, title: item.name, poster: item.poster });
    } catch (err: any) {
      setSeasonError(err.message);
    } finally {
      setSeasonBusy(false);
    }
  };

  // Default to the season of the most recently watched episode.
  const list = seasons.data ?? [];
  const lastWatched = history.data?.[0]?.id.split(':')[1];
  const season = list.find((s) => s.id === active) ?? list.find((s) => s.id === lastWatched) ?? list[0];

  if (seasons.isLoading) return <Spinner label="Loading episodes…" />;
  if (seasons.error) return <Empty>{(seasons.error as Error).message}</Empty>;
  if (!season) return <Empty>No episodes found.</Empty>;

  /** Everything playback, History and Downloads need for one episode. */
  const episodeItem = (season: Season, ep: Season['episodes'][number]) => {
    const key = `${item.id}:${season.id}:${ep.num}`;
    const request = {
      kind: 'episode' as const,
      seriesKind: kind,
      seriesId: item.id,
      cmd: ep.cmd,
      episode: ep.num,
      seasonId: season.id,
      episodeId: ep.id,
    };
    const data = {
      seriesId: item.id,
      seriesKind: kind,
      seriesName: item.name,
      seasonName: season.name,
      episode: ep.num,
      episodeName: ep.name,
      cmd: ep.cmd,
      seasonId: season.id,
      episodeId: ep.id,
    };
    return { kind: 'episode' as const, request, itemId: key, title: item.name, subtitle: `${season.name} · ${ep.name}`, poster: item.poster, data };
  };
  // Episodes not yet on the server (or whose download failed): what "Download season" adds.
  const missing = season.episodes.map((ep) => episodeItem(season, ep)).filter((e) => {
    const d = downloads.find(pid, 'episode', e.itemId);
    return (!d || d.status === 'failed') && !off.find(pid, 'episode', e.itemId);
  });
  // Every episode in order, across seasons: Up next plays the following one.
  const all = list.flatMap((s) => s.episodes.map((ep) => ({ season: s, ep })));
  const openEpisode = (i: number): OpenPlayer => {
    const { season: s, ep } = all[i];
    const it = episodeItem(s, ep);
    const h = progress.get(it.itemId);
    const done = h?.duration ? h.position / h.duration >= 0.95 : false;
    const device = off.find(pid, 'episode', it.itemId);
    const server = downloads.find(pid, 'episode', it.itemId);
    return {
      title: item.name,
      subtitle: it.subtitle,
      req: { ...it.request, start: h && !done && h.position > 30 ? h.position : 0 },
      history: { kind: 'episode', itemId: it.itemId, poster: item.poster, data: it.data },
      file: device ? { downloadId: device.id, device: true } : server?.status === 'ready' ? { downloadId: server.id } : undefined,
      next: i + 1 < all.length ? () => openEpisode(i + 1) : undefined,
    };
  };
  const downloadSeason = async () => {
    const n = missing.length;
    if (!confirm(`Download ${n} episode${n === 1 ? '' : 's'} of ${season.name}? They're queued on the server.`)) return;
    setSeasonError(null);
    setSeasonBusy(true);
    await downloads.addMany(
      pid,
      missing.map(({ kind: _k, ...body }) => body),
      (err, added) => setSeasonError(`${added ? `Queued ${added}, then stopped: ` : ''}${err.message}`),
    );
    setSeasonBusy(false);
  };

  return (
    <div className="episodes">
      {list.length > 1 && (
        <div className="season-tabs">
          {list.map((s) => (
            <button key={s.id} className={`chip ${s.id === season.id ? 'active' : ''}`} onClick={() => setActive(s.id)}>
              {s.name}
            </button>
          ))}
        </div>
      )}
      <div className="season-actions">
        <button
          className={`btn small ${following ? 'primary' : ''}`}
          onClick={toggleFollow}
          disabled={seasonBusy}
          aria-pressed={Boolean(following)}
          title={following ? 'New episodes download automatically. Tap to stop.' : 'Download new episodes automatically when they come out'}
        >
          {following ? '✓ Auto-downloading new episodes' : 'Auto-download new episodes'}
        </button>
        <button className="btn small" onClick={downloadSeason} disabled={seasonBusy || !missing.length}>
          <IconDownload width={14} height={14} />{' '}
          {!missing.length
            ? 'Season downloaded'
            : missing.length === season.episodes.length
              ? `Download season (${missing.length})`
              : `Download ${missing.length} more`}
        </button>
        {seasonError && <div className="notice err dl-error">{seasonError}</div>}
      </div>
      <ul className="episode-list">
        {season.episodes.map((ep) => {
          const epItem = episodeItem(season, ep);
          const key = epItem.itemId;
          const h = progress.get(key);
          const pct = h?.duration ? Math.min(1, h.position / h.duration) : 0;
          const resumeAt = h && pct < 0.95 && h.position > 30 ? h.position : 0;
          return (
            <li key={key} className="episode-row">
              <button
                className="episode"
                onClick={() => {
                  onPlay();
                  player.open(openEpisode(all.findIndex((e) => e.ep === ep)));
                }}
              >
                <span className="ep-num">{ep.num}</span>
                <span className="ep-name">
                  {ep.name}
                  {resumeAt > 0 && <span className="ep-resume"> · resume {fmtDuration(resumeAt)}</span>}
                  {pct >= 0.95 && <span className="ep-done"> · watched</span>}
                </span>
                <IconPlay width={16} height={16} />
                {pct > 0 && (
                  <div className="progress ep-progress">
                    <div style={{ width: `${pct * 100}%` }} />
                  </div>
                )}
              </button>
              <DownloadButton
                compact
                pid={pid}
                item={epItem}
              />
            </li>
          );
        })}
      </ul>
    </div>
  );
}
