import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { SearchPage } from '../../src/pages/SearchPage';
import { makeChannel, makePortal, mockApi, newQueryClient, renderWithProviders, reply, type ApiCall } from '../utils';

const source = { sessionId: 's1', url: '/stream/1.mp4', type: 'file', offset: 0, seek: 0 };

function deferred<T = unknown>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function setup(search: unknown, over: Record<string, unknown> = {}) {
  const calls = mockApi({
    'GET /api/portals': [makePortal()],
    'GET /api/p/1/search': search,
    'GET /api/p/1/favorites': [],
    'GET /api/p/1/history': [],
    'POST /api/p/1/play': source,
    'PUT /api/p/1/history': { ok: true },
    ...over,
  });
  const client = newQueryClient();
  client.setQueryData(['portals'], [makePortal()]);
  renderWithProviders(<SearchPage />, { client });
  return calls;
}

const type = (text: string) => fireEvent.change(screen.getByPlaceholderText('Search channels, movies, series'), { target: { value: text } });
const searches = (calls: ApiCall[]) => calls.filter((c) => c.path === '/api/p/1/search').map((c) => c.url.searchParams.get('q'));

describe('SearchPage', () => {
  test('asks for at least two characters before searching', async () => {
    const calls = setup({ live: [], vod: [], series: [] });
    expect(screen.getByPlaceholderText('Search channels, movies, series')).toHaveFocus();
    expect(screen.getByText('Type at least 2 characters.')).toBeInTheDocument();
    type(' a ');
    await act(() => new Promise((r) => setTimeout(r, 450)));
    expect(screen.getByText('Type at least 2 characters.')).toBeInTheDocument();
    expect(searches(calls)).toEqual([]);
  });

  test('searches after typing stops and lists channels, movies and series', async () => {
    const res = deferred();
    const calls = setup(() => res.promise, {
      'GET /api/p/1/vod/items/m1': { id: 'm1', name: 'News Movie', poster: null, description: 'Movie plot' },
    });
    type('ne');
    type('news & co');
    expect(await screen.findByText('Searching…')).toBeInTheDocument();
    await waitFor(() => expect(searches(calls)).toEqual(['news & co'])); // the request goes out just after the spinner shows
    expect(calls[calls.length - 1].url.search).toBe('?q=news%20%26%20co');

    await act(async () =>
      res.resolve({
        live: [makeChannel(0, { name: 'News 24', now_title: 'Headlines' }), makeChannel(1, { name: 'News 2', now_title: null })],
        vod: [{ id: 'm1', name: 'News Movie', poster: null, year: '2010', genres: 'Drama' }],
        series: [{ id: 's1', name: 'News Show', poster: null }],
      }),
    );
    expect(await screen.findByRole('heading', { name: 'Live TV' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Movies' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Series' })).toBeInTheDocument();
    expect(screen.getByText('Headlines')).toBeInTheDocument();
    expect(screen.getByText('2010 · Drama')).toBeInTheDocument();
    expect(screen.getByText('News Show').nextElementSibling!.textContent).toBe('');

    fireEvent.click(screen.getByText('News 24').closest('button')!);
    await waitFor(() => expect(calls.filter((c) => c.path === '/api/p/1/play').map((c) => c.body)).toEqual([{ kind: 'live', id: '100' }]));
    expect(document.querySelector('.player-subtitle')!.textContent).toBe('Headlines');
    fireEvent.click(screen.getByLabelText('Back'));

    fireEvent.click(screen.getByText('News 2').closest('button')!);
    await waitFor(() => expect(calls.filter((c) => c.path === '/api/p/1/play')).toHaveLength(2));
    expect(document.querySelector('.player-title')!.textContent).toBe('News 2');
    expect(document.querySelector('.player-subtitle')).toBeNull();
    fireEvent.click(screen.getByLabelText('Back'));

    fireEvent.click(screen.getByText('News Movie').closest('button')!);
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Movie plot')).toBeInTheDocument();
    expect(calls.some((c) => c.path === '/api/p/1/vod/items/m1')).toBe(true);
    fireEvent.click(within(dialog).getByLabelText('Close'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  test('opens a series result with the series detail', async () => {
    const calls = setup(
      { live: [], vod: [], series: [{ id: 's1', name: 'Only Show', poster: null, year: '2022' }] },
      { 'GET /api/p/1/series/items/s1': {}, 'GET /api/p/1/series/items/s1/seasons': [] },
    );
    type('only');
    fireEvent.click((await screen.findByText('Only Show')).closest('button')!);
    expect(screen.queryByRole('heading', { name: 'Live TV' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Movies' })).not.toBeInTheDocument();
    expect(await screen.findByText('No episodes found.')).toBeInTheDocument();
    expect(calls.some((c) => c.path === '/api/p/1/series/items/s1/seasons')).toBe(true);
  });

  test('says when nothing matched', async () => {
    setup({ live: [], vod: [], series: [] });
    type('zz');
    expect(await screen.findByText('No results for “zz”.')).toBeInTheDocument();
  });

  test('shows nothing when the search fails', async () => {
    const calls = setup(reply(500, { error: 'down' }));
    type('boom');
    await waitFor(() => expect(searches(calls)).toEqual(['boom']));
    await waitFor(() => expect(screen.queryByText('Searching…')).not.toBeInTheDocument());
    expect(document.querySelector('.search-results')).toBeNull();
    expect(document.querySelector('.empty')).toBeNull();
  });
});
