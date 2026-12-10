// The real virtualizer reports no rows until it has measured its scroll element. The global fake
// always renders every row, so this file swaps in one that reports none.
import { screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { VodPage } from '../../src/pages/VodPage';
import { makePortal, mockApi, renderWithProviders, type ApiCall } from '../utils';

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: () => ({ getVirtualItems: () => [], getTotalSize: () => 0, scrollToIndex: () => {}, measure: () => {} }),
}));

test('keeps loading pages while the grid has not measured any rows yet', async () => {
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 390 });
  try {
    const calls = mockApi({
      'GET /api/portals': [makePortal()],
      'GET /api/p/1/vod/categories': [{ id: 'c1', title: 'Action', hidden: 0, censored: 0, count: 2 }],
      'GET /api/p/1/favorites': [],
      'GET /api/p/1/vod/items': (c: ApiCall) => {
        const off = Number(c.url.searchParams.get('offset'));
        return { items: [{ id: `m${off}`, name: `Movie ${off}`, poster: null }], total: 2, complete: true };
      },
    });
    renderWithProviders(<VodPage kind="vod" />);
    await waitFor(() =>
      expect(calls.filter((c) => c.path === '/api/p/1/vod/items').map((c) => c.url.searchParams.get('offset'))).toEqual(['0', '1']),
    );
    expect(document.querySelector('.poster-scroll')).not.toBeNull();
    expect(screen.queryByText('Movie 0')).not.toBeInTheDocument();
  } finally {
    delete (HTMLElement.prototype as any).clientWidth;
  }
});
