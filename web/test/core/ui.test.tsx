import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Empty, GroupList, Logo, Progress, Sheet, Spinner } from '../../src/components/ui';

afterEach(() => vi.useRealTimers());

describe('Sheet', () => {
  test('closes on Escape, the close button and the backdrop, but not on inner clicks', async () => {
    const onClose = vi.fn();
    const { container, unmount } = render(
      <Sheet onClose={onClose}>
        <p>Body</p>
      </Sheet>,
    );
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveClass('sheet');
    expect(dialog).not.toHaveClass('sheet-wide');

    await userEvent.click(screen.getByText('Body'));
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(2);
    await userEvent.click(container.querySelector('.sheet-backdrop')!);
    expect(onClose).toHaveBeenCalledTimes(3);

    unmount();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  test('wide variant', () => {
    render(<Sheet onClose={() => {}} wide>x</Sheet>);
    expect(screen.getByRole('dialog')).toHaveClass('sheet-wide');
  });
});

describe('Logo', () => {
  test('shows up to two initials when there is no image', () => {
    const { container } = render(<Logo src={null} name="bbc one (hd)" />);
    expect(container.firstChild).toHaveClass('logo', 'logo-fallback');
    expect(container.firstChild).toHaveTextContent('BO');
  });

  test('shows a dot when the name has no letters or digits', () => {
    const { container } = render(<Logo src={null} name="★ — ★" className="poster" />);
    expect(container.firstChild).toHaveClass('poster', 'logo-fallback');
    expect(container.firstChild).toHaveTextContent('•');
  });

  test('renders the image, falls back on error, and retries for a new src', () => {
    const { container, rerender } = render(<Logo src="http://x/a.png" name="Alpha Beta" />);
    const image = container.querySelector('img')!;
    expect(image).toHaveAttribute('src', 'http://x/a.png');
    expect(image).toHaveAttribute('loading', 'lazy');
    fireEvent.error(image);
    expect(container.querySelector('img')).toBeNull();
    expect(container.firstChild).toHaveTextContent('AB');
    rerender(<Logo src="http://x/b.png" name="Alpha Beta" />);
    expect(container.querySelector('img')).toHaveAttribute('src', 'http://x/b.png');
  });
});

describe('Progress', () => {
  const bar = (c: HTMLElement) => (c.querySelector('.progress > div') as HTMLElement | null)?.style.width;

  test('renders nothing without a valid window', () => {
    expect(render(<Progress start={null} stop={10} />).container).toBeEmptyDOMElement();
    expect(render(<Progress start={10} stop={null} />).container).toBeEmptyDOMElement();
    expect(render(<Progress start={10} stop={10} />).container).toBeEmptyDOMElement();
  });

  test('shows elapsed percentage, clamped to 0..100, and advances over time', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000 * 1000);
    const now = 1_000_000;
    expect(bar(render(<Progress start={now - 25} stop={now + 75} />).container)).toBe('25%');
    expect(bar(render(<Progress start={now + 10} stop={now + 20} />).container)).toBe('0%');
    expect(bar(render(<Progress start={now - 20} stop={now - 10} />).container)).toBe('100%');
    const live = render(<Progress start={now} stop={now + 60} />).container;
    expect(bar(live)).toBe('0%');
    act(() => vi.advanceTimersByTime(30_000));
    expect(bar(live)).toBe('50%');
  });
});

test('Empty and Spinner', () => {
  render(<Empty>Nothing here</Empty>);
  expect(screen.getByText('Nothing here')).toHaveClass('empty');
  const { container, rerender } = render(<Spinner />);
  expect(screen.getByLabelText('Loading')).toBeInTheDocument();
  expect(container.querySelector('.spinner-label')).toBeNull();
  rerender(<Spinner label="Syncing" />);
  expect(screen.getByText('Syncing')).toHaveClass('spinner-label');
});

test('GroupList marks the active group, shows counts and icons, and selects', async () => {
  const onSelect = vi.fn();
  render(
    <GroupList
      active="b"
      onSelect={onSelect}
      groups={[
        { id: 'a', title: 'All', count: 12, icon: <i data-testid="icon" /> },
        { id: 'b', title: 'News', count: null },
        { id: 'c', title: 'Kids' },
      ]}
    />,
  );
  const [all, news, kids] = screen.getAllByRole('button');
  expect(news).toHaveClass('group', 'active');
  expect(all).not.toHaveClass('active');
  expect(all).toHaveTextContent('All12');
  expect(screen.getByTestId('icon')).toBeInTheDocument();
  expect(news.querySelector('.group-count')).toBeNull();
  expect(kids.querySelector('.group-count')).toBeNull();
  await userEvent.click(kids);
  expect(onSelect).toHaveBeenCalledWith('c');
});
