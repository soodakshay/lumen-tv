import { act, render, screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { usePortal } from '../../src/state';
import { makePortal, mockApi, renderWithProviders } from '../utils';

function Show() {
  const { portals, portal, pid, loading, setActive } = usePortal();
  return (
    <div>
      <div data-testid="info">{loading ? 'loading' : `${portals.length}|${portal?.name ?? 'none'}|${pid}`}</div>
      {portals.map((p) => (
        <button key={p.id} onClick={() => setActive(p.id)}>
          use {p.name}
        </button>
      ))}
    </div>
  );
}

test('defaults to the first portal and switches the active one (persisted)', async () => {
  mockApi({ 'GET /api/portals': [makePortal({ id: 1, name: 'One' }), makePortal({ id: 2, name: 'Two' })] });
  renderWithProviders(<Show />);
  expect(screen.getByTestId('info')).toHaveTextContent('loading');
  await waitFor(() => expect(screen.getByTestId('info')).toHaveTextContent('2|One|1'));
  act(() => screen.getByText('use Two').click());
  expect(screen.getByTestId('info')).toHaveTextContent('2|Two|2');
  expect(localStorage.getItem('lumen.portal')).toBe('2');
});

test('restores the stored portal, and falls back to the first when it no longer exists', async () => {
  localStorage.setItem('lumen.portal', '2');
  mockApi({ 'GET /api/portals': [makePortal({ id: 1, name: 'One' }), makePortal({ id: 2, name: 'Two' })] });
  const a = renderWithProviders(<Show />);
  await waitFor(() => expect(screen.getByTestId('info')).toHaveTextContent('2|Two|2'));
  a.unmount();

  localStorage.setItem('lumen.portal', '9');
  renderWithProviders(<Show />);
  await waitFor(() => expect(screen.getByTestId('info')).toHaveTextContent('2|One|1'));
});

test('no portals: portal is null and pid is 0', async () => {
  mockApi({ 'GET /api/portals': [] });
  renderWithProviders(<Show />);
  await waitFor(() => expect(screen.getByTestId('info')).toHaveTextContent('0|none|0'));
});

test('polls quickly while a sync runs and refreshes portal data when it finishes', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    let running = true;
    const calls = mockApi({
      'GET /api/portals': () => [makePortal({ id: 1, sync: { running, stage: 'channels', progress: 10, error: null, startedAt: 1, finishedAt: null } }), makePortal({ id: 2, name: 'Other' })],
    });
    const { client } = renderWithProviders(<Show />);
    client.setQueryData(['channels', 1, 'all'], []);
    client.setQueryData(['channels', 2, 'all'], []);
    await waitFor(() => expect(screen.getByTestId('info')).toHaveTextContent('2|Mock|1'));
    expect(calls).toHaveLength(1);

    running = false;
    await act(() => vi.advanceTimersByTimeAsync(1500));
    await waitFor(() => expect(calls).toHaveLength(2));
    await waitFor(() => expect(client.getQueryState(['channels', 1, 'all'])?.isInvalidated).toBe(true));
    expect(client.getQueryState(['channels', 2, 'all'])?.isInvalidated).toBe(false);
    expect(client.getQueryState(['portals'])?.isInvalidated).toBe(false);

    // Idle: the slow 60s poll applies.
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(calls).toHaveLength(2);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(calls.length).toBeGreaterThanOrEqual(3);
  } finally {
    vi.useRealTimers();
  }
});

test('usePortal throws outside the provider', () => {
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(() => render(<Show />)).toThrow('usePortal outside PortalProvider');
  err.mockRestore();
});
