import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../api';
import { IconSearch } from '../components/Icons';
import { usePlayer } from '../components/PlayerOverlay';
import { Empty, Logo, Spinner } from '../components/ui';
import { useDebounced } from '../hooks';
import { usePortal } from '../state';
import type { Channel, VodItem, VodKind } from '../types';
import { VodDetail } from './VodPage';

export function SearchPage() {
  const { pid } = usePortal();
  const player = usePlayer();
  const [text, setText] = useState('');
  const q = useDebounced(text.trim(), 400);
  const [selected, setSelected] = useState<{ kind: VodKind; item: VodItem } | null>(null);
  const res = useQuery({
    queryKey: ['search', pid, q],
    queryFn: () => api<{ live: Channel[]; vod: VodItem[]; series: VodItem[] }>(`/api/p/${pid}/search?q=${encodeURIComponent(q)}`),
    enabled: q.length >= 2,
  });
  const d = res.data;
  const nothing = d && !d.live.length && !d.vod.length && !d.series.length;

  return (
    <div className="search-page">
      <div className="vod-search big">
        <IconSearch />
        <input autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder="Search channels, movies, series" />
      </div>
      {q.length < 2 ? (
        <Empty>Type at least 2 characters.</Empty>
      ) : res.isLoading ? (
        <Spinner label="Searching…" />
      ) : nothing ? (
        <Empty>No results for “{q}”.</Empty>
      ) : (
        d && (
          <div className="search-results">
            {d.live.length > 0 && (
              <section>
                <h3>Live TV</h3>
                <div className="result-list">
                  {d.live.map((ch) => (
                    <button
                      key={ch.id}
                      className="result"
                      onClick={() =>
                        player.open({
                          title: ch.name,
                          subtitle: ch.now_title ?? undefined,
                          req: { kind: 'live', id: ch.id },
                          history: { kind: 'live', itemId: ch.id, poster: ch.logo },
                        })
                      }
                    >
                      <Logo src={ch.logo} name={ch.name} />
                      <div>
                        <div className="result-name">{ch.name}</div>
                        <div className="result-sub">{ch.now_title}</div>
                      </div>
                    </button>
                  ))}
                </div>
              </section>
            )}
            {(['vod', 'series'] as const).map(
              (kind) =>
                d[kind].length > 0 && (
                  <section key={kind}>
                    <h3>{kind === 'vod' ? 'Movies' : 'Series'}</h3>
                    <div className="result-list">
                      {d[kind].map((it) => (
                        <button key={it.id} className="result" onClick={() => setSelected({ kind, item: it })}>
                          <Logo src={it.poster} name={it.name} className="logo poster-thumb" />
                          <div>
                            <div className="result-name">{it.name}</div>
                            <div className="result-sub">{[it.year, it.genres].filter(Boolean).join(' · ')}</div>
                          </div>
                        </button>
                      ))}
                    </div>
                  </section>
                ),
            )}
          </div>
        )
      )}
      {selected && <VodDetail kind={selected.kind} item={selected.item} onClose={() => setSelected(null)} />}
    </div>
  );
}
