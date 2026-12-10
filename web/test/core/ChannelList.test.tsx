import { screen, render, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, test, vi } from 'vitest';
import { ChannelList } from '../../src/components/ChannelList';
import { makeChannel } from '../utils';

const virt = () => (globalThis as any).__virtualizer as { scrollToIndex: ReturnType<typeof vi.fn> } | undefined;

beforeEach(() => virt()?.scrollToIndex.mockClear());

const channels = [
  makeChannel(0, { archive: 1, logo: 'http://x/l.png' }),
  makeChannel(1, { number: null, now_title: null, now_start: null }),
  makeChannel(2),
];

function setup(currentId: string | null, favIds = new Set<string>()) {
  const onSelect = vi.fn();
  const onToggleFav = vi.fn();
  const utils = render(<ChannelList channels={channels} currentId={currentId} favIds={favIds} onSelect={onSelect} onToggleFav={onToggleFav} />);
  const rows = () => Array.from(utils.container.querySelectorAll<HTMLElement>('.ch-row'));
  return { ...utils, onSelect, onToggleFav, rows };
}

test('renders each channel with number, logo, catch-up badge, programme and progress', () => {
  const { rows } = setup(null);
  const [a, b, c] = rows();
  expect(rows()).toHaveLength(3);
  expect(a).toHaveStyle({ transform: 'translateY(0px)', height: '64px' });
  expect(c).toHaveStyle({ transform: 'translateY(128px)' });
  expect(within(a).getByText('1')).toHaveClass('ch-num');
  expect(a.querySelector('img')).toHaveAttribute('src', 'http://x/l.png');
  expect(within(a).getByTitle('Catch-up available')).toBeInTheDocument();
  expect(within(a).getByText('Show on 1')).toBeInTheDocument();
  expect(a.querySelector('.progress')).not.toBeNull();

  expect(b.querySelector('.ch-num')).toBeEmptyDOMElement();
  expect(b.querySelector('.ch-prog')).toBeEmptyDOMElement();
  expect(b.querySelector('.progress')).toBeNull();
  expect(within(b).queryByTitle('Catch-up available')).toBeNull();
  expect(b.querySelector('.logo-fallback')).toHaveTextContent('C2');
  expect(virt()!.scrollToIndex).not.toHaveBeenCalled();
});

test('highlights and scrolls to the playing channel', () => {
  const { rows, rerender, onSelect, onToggleFav } = setup('102');
  expect(rows()[2]).toHaveClass('active');
  expect(rows()[0]).not.toHaveClass('active');
  expect(virt()!.scrollToIndex).toHaveBeenCalledWith(2, { align: 'auto' });

  virt()!.scrollToIndex.mockClear();
  rerender(<ChannelList channels={channels} currentId="missing" favIds={new Set()} onSelect={onSelect} onToggleFav={onToggleFav} />);
  expect(virt()!.scrollToIndex).not.toHaveBeenCalled();
});

test('selecting a row and toggling favourites (without selecting)', async () => {
  const { rows, onSelect, onToggleFav } = setup(null, new Set(['101']));
  await userEvent.click(within(rows()[0]).getByText('Channel 1'));
  expect(onSelect).toHaveBeenCalledWith(channels[0]);

  const remove = screen.getByRole('button', { name: 'Remove from favorites' });
  expect(remove).toHaveClass('star', 'on');
  expect(remove.querySelector('svg')).toHaveAttribute('fill', 'currentColor');
  await userEvent.click(remove);
  expect(onToggleFav).toHaveBeenCalledWith(channels[1]);

  const adds = screen.getAllByRole('button', { name: 'Add to favorites' });
  expect(adds).toHaveLength(2);
  expect(adds[0]).not.toHaveClass('on');
  await userEvent.click(adds[0]);
  expect(onToggleFav).toHaveBeenLastCalledWith(channels[0]);
  expect(onSelect).toHaveBeenCalledTimes(1);
});
