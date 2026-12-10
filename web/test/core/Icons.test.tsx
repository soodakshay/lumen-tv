import { render } from '@testing-library/react';
import { expect, test } from 'vitest';
import * as Icons from '../../src/components/Icons';

test.each(Object.entries(Icons))('%s renders a decorative 24x24 svg and accepts overrides', (_name, Icon) => {
  const { container } = render(<Icon width={10} className="x" />);
  const svg = container.querySelector('svg')!;
  expect(svg).toHaveAttribute('viewBox', '0 0 24 24');
  expect(svg).toHaveAttribute('aria-hidden', 'true');
  expect(svg).toHaveAttribute('width', '10');
  expect(svg).toHaveAttribute('height', '22');
  expect(svg).toHaveClass('x');
});

test('IconStar is outlined by default and filled when asked', () => {
  const { container, rerender } = render(<Icons.IconStar />);
  expect(container.querySelector('svg')).toHaveAttribute('fill', 'none');
  rerender(<Icons.IconStar filled />);
  expect(container.querySelector('svg')).toHaveAttribute('fill', 'currentColor');
});
