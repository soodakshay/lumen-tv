import { screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import { usePortal } from '../src/state';
import { makePortal, mockApi, renderWithProviders } from './utils';

function Show() {
  const { portal } = usePortal();
  return <div>{portal?.name ?? 'none'}</div>;
}

test('smoke: providers + fetch mock', async () => {
  mockApi({ 'GET /api/portals': [makePortal()] });
  renderWithProviders(<Show />);
  expect(await screen.findByText('Mock')).toBeInTheDocument();
});
