import { QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import App from '../../src/App';
import { type ApiCall, makePortal, mockApi, newQueryClient, reply } from '../utils';

vi.mock('../../src/pages/LivePage', () => ({ LivePage: () => <div>LivePage</div> }));
vi.mock('../../src/pages/GuidePage', () => ({ GuidePage: () => <div>GuidePage</div> }));
vi.mock('../../src/pages/VodPage', () => ({ VodPage: ({ kind }: { kind: string }) => <div>VodPage {kind}</div> }));
vi.mock('../../src/pages/SearchPage', () => ({ SearchPage: () => <div>SearchPage</div> }));
vi.mock('../../src/pages/SettingsPage', () => ({ SettingsPage: () => <div>SettingsPage</div> }));
vi.mock('../../src/pages/PortalForm', () => ({ PortalForm: ({ welcome }: { welcome?: boolean }) => <div>PortalForm{welcome ? ' welcome' : ''}</div> }));

afterEach(() => window.history.pushState({}, '', '/'));

function renderApp(path = '/') {
  window.history.pushState({}, '', path);
  const client = newQueryClient();
  return { client, ...render(<QueryClientProvider client={client}><App /></QueryClientProvider>) };
}

const open = { required: false, ok: true };

describe('auth gate', () => {
  test('shows a spinner while checking, then the app', async () => {
    mockApi({ 'GET /api/auth': open, 'GET /api/portals': [makePortal()] });
    renderApp();
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();
    expect(await screen.findByText('LivePage')).toBeInTheDocument();
  });

  test('shows a message when the server is unreachable', async () => {
    mockApi({ 'GET /api/auth': reply(503, { error: 'Service Unavailable' }) });
    renderApp();
    expect(await screen.findByText("Can't reach the Lumen server. (Service Unavailable)")).toBeInTheDocument();
  });

  test('a null auth answer is treated as open', async () => {
    mockApi({ 'GET /api/auth': null, 'GET /api/portals': [makePortal()] });
    renderApp('/guide');
    expect(await screen.findByText('GuidePage')).toBeInTheDocument();
  });

  test('requires a password: wrong one shows the error, right one lets you in', async () => {
    let authed = false;
    const calls = mockApi({
      'GET /api/auth': () => ({ required: true, ok: authed }),
      'POST /api/auth/login': (c: ApiCall) => {
        if (c.body.password !== 'hunter2') return reply(401, { error: 'Wrong password' });
        authed = true;
        return { ok: true };
      },
      'GET /api/portals': [makePortal()],
    });
    const onUnauth = vi.fn();
    window.addEventListener('lumen:unauthorized', onUnauth);
    renderApp('/live');
    const input = await screen.findByLabelText('Password');
    expect(screen.getByRole('heading', { name: 'Lumen TV' })).toBeInTheDocument();
    expect(input).toHaveFocus();

    await userEvent.type(input, 'nope');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('Wrong password')).toHaveClass('notice', 'err');
    expect(onUnauth).not.toHaveBeenCalled();

    await userEvent.clear(input);
    await userEvent.type(input, 'hunter2{Enter}');
    expect(await screen.findByText('LivePage')).toBeInTheDocument();
    expect(calls.filter((c) => c.path === '/api/auth/login').map((c) => c.body)).toEqual([{ password: 'nope' }, { password: 'hunter2' }]);
    window.removeEventListener('lumen:unauthorized', onUnauth);
  });

  test('a 401 elsewhere re-checks auth and drops back to the login screen', async () => {
    let ok = true;
    const calls = mockApi({ 'GET /api/auth': () => ({ required: true, ok }), 'GET /api/portals': [makePortal()] });
    const { unmount } = renderApp();
    expect(await screen.findByText('LivePage')).toBeInTheDocument();
    ok = false;
    act(() => {
      window.dispatchEvent(new Event('lumen:unauthorized'));
    });
    expect(await screen.findByLabelText('Password')).toBeInTheDocument();
    const authCalls = () => calls.filter((c) => c.path === '/api/auth').length;
    expect(authCalls()).toBe(2);

    unmount();
    window.dispatchEvent(new Event('lumen:unauthorized'));
    await new Promise((r) => setTimeout(r, 10));
    expect(authCalls()).toBe(2);
  });
});

describe('shell', () => {
  test('renders the navigation rail', async () => {
    mockApi({ 'GET /api/auth': open, 'GET /api/portals': [makePortal()] });
    renderApp('/settings');
    expect(await screen.findByText('SettingsPage')).toBeInTheDocument();
    const nav = screen.getByRole('navigation');
    expect(within(nav).getByText('Lumen')).toHaveClass('brand');
    const links = within(nav).getAllByRole('link');
    expect(links.map((l) => [l.textContent, l.getAttribute('href')])).toEqual([
      ['Live TV', '/live'],
      ['Guide', '/guide'],
      ['Movies', '/movies'],
      ['Series', '/series'],
      ['History', '/history'],
      ['Search', '/search'],
      ['Settings', '/settings'],
    ]);
    expect(within(nav).getByRole('link', { name: 'Settings' })).toHaveClass('active');
    await userEvent.click(within(nav).getByRole('link', { name: 'Movies' }));
    expect(await screen.findByText('VodPage vod')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/movies');
  });

  test.each([
    ['/', 'LivePage', '/live'],
    ['/live', 'LivePage', '/live'],
    ['/guide', 'GuidePage', '/guide'],
    ['/movies', 'VodPage vod', '/movies'],
    ['/series', 'VodPage series', '/series'],
    ['/search', 'SearchPage', '/search'],
    ['/settings', 'SettingsPage', '/settings'],
    ['/settings/portals/new', 'PortalForm', '/settings/portals/new'],
    ['/settings/portals/3', 'PortalForm', '/settings/portals/3'],
    ['/nowhere', 'LivePage', '/live'],
  ])('route %s renders %s', async (path, text, finalPath) => {
    mockApi({ 'GET /api/auth': open, 'GET /api/portals': [makePortal()] });
    renderApp(path);
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(window.location.pathname).toBe(finalPath);
  });

  test('portal-bound pages wait for portals, and welcome you to add one when there are none', async () => {
    let release!: (v: unknown) => void;
    mockApi({ 'GET /api/auth': open, 'GET /api/portals': () => new Promise((r) => (release = r)) });
    renderApp('/search');
    await waitFor(() => expect(release).toBeTypeOf('function'));
    expect(screen.getByRole('navigation')).toBeInTheDocument();
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();
    await act(async () => release([]));
    expect(await screen.findByText('PortalForm welcome')).toBeInTheDocument();
    expect(screen.queryByText('SearchPage')).toBeNull();
  });

  test.each([
    [40, 'Syncing Mock: channels (40%)'],
    [null, 'Syncing Mock: channels…'],
  ])('shows a sync banner while the active portal syncs (progress %s)', async (progress, text) => {
    mockApi({
      'GET /api/auth': open,
      'GET /api/portals': [makePortal({ sync: { running: true, stage: 'channels', progress, error: null, startedAt: 1, finishedAt: null } })],
    });
    const { container } = renderApp('/live');
    await screen.findByText('LivePage');
    expect(container.querySelector('.sync-banner')).toHaveTextContent(text);
  });

  test('no banner when idle', async () => {
    mockApi({ 'GET /api/auth': open, 'GET /api/portals': [makePortal()] });
    const { container } = renderApp('/live');
    await screen.findByText('LivePage');
    expect(container.querySelector('.sync-banner')).toBeNull();
  });
});
