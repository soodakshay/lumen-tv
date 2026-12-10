// Global test setup: browser APIs jsdom lacks, and a deterministic list virtualizer.
import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach, vi } from 'vitest';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

// matchMedia — tests can override with setMatchMedia() from test/utils.
window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addEventListener: () => {},
  removeEventListener: () => {},
  addListener: () => {},
  removeListener: () => {},
  dispatchEvent: () => false,
})) as unknown as typeof window.matchMedia;

// ResizeObserver
class RO {
  cb: ResizeObserverCallback;
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb;
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as any).ResizeObserver ??= RO;

// HTMLMediaElement: jsdom doesn't implement playback.
Object.defineProperty(HTMLMediaElement.prototype, 'play', { configurable: true, writable: true, value: vi.fn(() => Promise.resolve()) });
Object.defineProperty(HTMLMediaElement.prototype, 'load', { configurable: true, writable: true, value: vi.fn() });
Object.defineProperty(HTMLMediaElement.prototype, 'canPlayType', { configurable: true, writable: true, value: vi.fn(() => '') });

// jsdom has no layout, so the real virtualizer renders nothing. This fake renders every row
// at its estimated size and records calls so tests can assert on them.
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: (opts: {
    count: number;
    estimateSize: (i: number) => number;
    paddingStart?: number;
    getScrollElement: () => Element | null;
  }) => {
    opts.getScrollElement();
    const pad = opts.paddingStart ?? 0;
    const items = Array.from({ length: opts.count }, (_, i) => {
      const size = opts.estimateSize(i);
      return { index: i, key: i, start: pad + i * size, size, end: pad + (i + 1) * size, lane: 0 };
    });
    const total = items.length ? items[items.length - 1].end : pad;
    const v = (globalThis as any).__virtualizer ?? ((globalThis as any).__virtualizer = { scrollToIndex: vi.fn(), measure: vi.fn() });
    return { getVirtualItems: () => items, getTotalSize: () => total, scrollToIndex: v.scrollToIndex, measure: v.measure };
  },
}));
