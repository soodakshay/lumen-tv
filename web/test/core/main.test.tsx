import { act, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { makePortal, mockApi } from '../utils';

vi.mock('../../src/pages/LivePage', () => ({ LivePage: () => <div>LivePage</div> }));

afterEach(() => {
  document.body.innerHTML = '';
  window.history.pushState({}, '', '/');
});

test('mounts the app into #root with a query client', async () => {
  const root = document.createElement('div');
  root.id = 'root';
  document.body.appendChild(root);
  window.history.pushState({}, '', '/live');
  const calls = mockApi({ 'GET /api/auth': { required: false, ok: true }, 'GET /api/portals': [makePortal()] });
  await act(async () => {
    await import('../../src/main');
  });
  expect(await screen.findByText('LivePage')).toBeInTheDocument();
  expect(root).toContainElement(screen.getByText('LivePage'));
  expect(screen.getByText('Lumen')).toHaveClass('brand');
  expect(calls.map((c) => c.path)).toEqual(expect.arrayContaining(['/api/auth', '/api/portals']));
});
