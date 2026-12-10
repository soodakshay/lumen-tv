import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useRef } from 'react';
import type { Channel } from '../types';
import { IconStar } from './Icons';
import { Logo, Progress } from './ui';

interface Props {
  channels: Channel[];
  currentId: string | null;
  favIds: Set<string>;
  onSelect: (ch: Channel) => void;
  onToggleFav: (ch: Channel) => void;
}

export function ChannelList({ channels, currentId, favIds, onSelect, onToggleFav }: Props) {
  const parentRef = useRef<HTMLDivElement>(null);
  const rv = useVirtualizer({
    count: channels.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 64,
    overscan: 10,
  });

  // Keep the playing channel visible when zapping.
  useEffect(() => {
    if (!currentId) return;
    const i = channels.findIndex((c) => c.id === currentId);
    if (i >= 0) rv.scrollToIndex(i, { align: 'auto' });
  }, [currentId, channels, rv]);

  return (
    <div className="channel-scroll" ref={parentRef}>
      <div style={{ height: rv.getTotalSize(), position: 'relative' }}>
        {rv.getVirtualItems().map((v) => {
          const ch = channels[v.index];
          const fav = favIds.has(ch.id);
          return (
            <div
              key={ch.id}
              className={`ch-row ${ch.id === currentId ? 'active' : ''}`}
              style={{ transform: `translateY(${v.start}px)`, height: v.size }}
              onClick={() => onSelect(ch)}
            >
              <span className="ch-num">{ch.number ?? ''}</span>
              <Logo src={ch.logo} name={ch.name} />
              <div className="ch-meta">
                <div className="ch-name">
                  {ch.name}
                  {ch.archive ? <span className="badge" title="Catch-up available">⟲</span> : null}
                </div>
                <div className="ch-prog">{ch.now_title ?? ''}</div>
                <Progress start={ch.now_start} stop={ch.now_stop} />
              </div>
              <button
                className={`icon-btn star ${fav ? 'on' : ''}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleFav(ch);
                }}
                aria-label={fav ? 'Remove from favorites' : 'Add to favorites'}
              >
                <IconStar filled={fav} width={18} height={18} />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
