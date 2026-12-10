import { act, fireEvent, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { describe, expect, test } from 'vitest';
import { PortalForm } from '../../src/pages/PortalForm';
import type { Portal } from '../../src/types';
import { makePortal, mockApi, newQueryClient, renderWithProviders, reply, type ApiCall } from '../utils';

function deferred<T = unknown>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function setup(
  ui: ReactElement,
  { route, path, portals = [], routes = {} }: { route: string; path: string; portals?: Portal[]; routes?: Record<string, unknown> },
) {
  const calls = mockApi({ 'GET /api/portals': portals, ...routes });
  const client = newQueryClient();
  client.setQueryData(['portals'], portals);
  const r = renderWithProviders(ui, { route, path, client });
  return { calls, ...r };
}

const field = (label: string | RegExp) => screen.getByLabelText(label) as HTMLInputElement;
const fill = (label: string | RegExp, value: string) => fireEvent.change(field(label), { target: { value } });
const blank = { name: '', url: '', mac: '', serial: '', device_id: '', device_id2: '', signature: '', login: '', password: '', timezone: '', stb_model: '' };
const writes = (calls: ApiCall[]) => calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`);

describe('PortalForm', () => {
  test('welcome: tests a connection with the entered details', async () => {
    const res = deferred();
    const { calls } = setup(<PortalForm welcome />, {
      route: '/',
      path: '/',
      routes: { 'POST /api/portals/test': () => res.promise, 'POST /api/portals': makePortal({ id: 2 }) },
    });
    expect(screen.getByRole('heading', { name: 'Welcome to Lumen TV' })).toBeInTheDocument();
    const testBtn = screen.getByRole('button', { name: 'Test connection' });
    expect(testBtn).toBeDisabled();
    fill('Portal URL', 'http://iptv.example/c/');
    expect(testBtn).toBeDisabled();
    fill('MAC address', '00:1A:79:00:00:01');
    fill(/^Name/, 'Home');
    expect(testBtn).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Save & sync' })).toBeInTheDocument();

    fireEvent.click(testBtn);
    expect(screen.getByRole('button', { name: 'Testing…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save & sync' })).toBeDisabled();
    await act(async () => res.resolve({ apiUrl: 'http://iptv.example/stalker_portal/server/load.php', expiry: 'June 1, 2027', liveGroups: 12, serial: 'X', model: 'MAG270' }));
    expect(screen.getByText('Connected via http://iptv.example/stalker_portal/server/load.php as MAG270. 12 live groups. Expires: June 1, 2027.')).toHaveClass('notice', 'ok');
    expect(screen.getByRole('button', { name: 'Test connection' })).toBeEnabled();
    expect(calls.find((c) => c.path === '/api/portals/test')!.body).toEqual({
      ...blank,
      name: 'Home',
      url: 'http://iptv.example/c/',
      mac: '00:1A:79:00:00:01',
    });

    // Saving from the welcome screen adds the portal and opens Live TV.
    fireEvent.click(screen.getByRole('button', { name: 'Save & sync' }));
    expect(await screen.findByTestId('other-route')).toBeInTheDocument();
    expect(writes(calls)).toEqual(['POST /api/portals/test', 'POST /api/portals']);
    // The model the test connected with is saved, so the first sync doesn't detect it again.
    expect(calls.find((c) => c.path === '/api/portals')!.body).toMatchObject({ stb_model: '', detected_model: 'MAG270' });
    expect(localStorage.getItem('lumen.portal')).toBe('2');
  });

  test('reports test results without an expiry, and test failures', async () => {
    let ok = true;
    setup(<PortalForm />, {
      route: '/settings/portals/new',
      path: '/settings/portals/new',
      routes: { 'POST /api/portals/test': () => (ok ? { apiUrl: 'http://a/', expiry: null, liveGroups: 3, serial: 'X', model: 'MAG250' } : reply(400, { error: 'Handshake failed' })) },
    });
    expect(screen.getByRole('heading', { name: 'Add portal' })).toBeInTheDocument();
    fill('Portal URL', 'http://a/c/');
    fill('MAC address', '00:1A:79:00:00:02');
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(await screen.findByText('Connected via http://a/ as MAG250. 3 live groups.')).toBeInTheDocument();
    ok = false;
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(screen.queryByText(/Connected via/)).not.toBeInTheDocument();
    expect(await screen.findByText('Handshake failed')).toHaveClass('notice', 'err');
  });

  test('adds a portal with advanced identity fields, activates it and goes to Live TV', async () => {
    const save = deferred();
    const { calls } = setup(<PortalForm />, {
      route: '/settings/portals/new',
      path: '/settings/portals/new',
      routes: { 'POST /api/portals': () => save.promise },
    });
    fill('Portal URL', 'http://b/c/');
    fill('MAC address', '00:1A:79:00:00:03');
    expect(screen.queryByLabelText('Serial number')).not.toBeInTheDocument();
    const toggle = screen.getByRole('button', { name: /Device identity/ });
    expect(toggle.textContent).toMatch(/^▸/);
    fireEvent.click(toggle);
    expect(toggle.textContent).toMatch(/^▾/);
    fill('Serial number', 'SN1');
    fill('Device ID', 'D1');
    fill('Device ID 2', 'D2');
    fill('Signature', 'SIG');
    fill('Login', 'user');
    fill('Password', 'pw');
    fill('Timezone', 'Europe/London');
    expect(field('STB model').value).toBe('');
    expect(screen.getByRole('option', { name: 'Auto (detect)' })).toBeInTheDocument();
    fill('STB model', 'MAG424');
    expect(field('Password')).toHaveAttribute('placeholder', '');
    expect(field('Timezone').placeholder).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);

    fireEvent.click(screen.getByRole('button', { name: 'Save & sync' }));
    expect(await screen.findByRole('button', { name: 'Saving…' })).toBeDisabled();
    await act(async () => save.resolve(makePortal({ id: 5 })));
    expect(await screen.findByTestId('other-route')).toBeInTheDocument();
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({
      name: '',
      url: 'http://b/c/',
      mac: '00:1A:79:00:00:03',
      serial: 'SN1',
      device_id: 'D1',
      device_id2: 'D2',
      signature: 'SIG',
      login: 'user',
      password: 'pw',
      timezone: 'Europe/London',
      stb_model: 'MAG424',
    });
    expect(writes(calls)).toEqual(['POST /api/portals']);
    expect(localStorage.getItem('lumen.portal')).toBe('5');
  });

  test('edits a portal: prefilled, keeps the saved password, saves, resyncs and returns to settings', async () => {
    const portal = makePortal({ id: 3, name: 'Office', serial: 'SER', timezone: 'UTC', has_password: true });
    const { calls } = setup(<PortalForm />, {
      route: '/settings/portals/3',
      path: '/settings/portals/:id',
      portals: [makePortal(), portal],
      routes: {
        'PUT /api/portals/3': portal,
        'POST /api/portals/3/sync': { ok: true },
        'POST /api/portals/test': { apiUrl: 'http://a/', expiry: null, liveGroups: 1, serial: 'X', model: 'MAG254' },
      },
    });
    expect(screen.getByRole('heading', { name: 'Edit Office' })).toBeInTheDocument();
    expect(field('Portal URL').value).toBe(portal.url);
    expect(field('MAC address').value).toBe(portal.mac);
    // Advanced section opens because the portal has custom identity values.
    expect(field('Serial number').value).toBe('SER');
    expect(field('Device ID').value).toBe('');
    expect(field('Timezone').value).toBe('UTC');
    expect(field('Password').value).toBe('');
    expect(field('Password')).toHaveAttribute('placeholder', 'Saved — leave blank to keep');

    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    await screen.findByText(/Connected via/);
    expect(calls.find((c) => c.path === '/api/portals/test')!.body).not.toHaveProperty('password');

    fill(/^Name/, 'Office 2');
    fireEvent.click(screen.getByRole('button', { name: 'Save & resync' }));
    expect(await screen.findByTestId('other-route')).toBeInTheDocument();
    const put = calls.find((c) => c.method === 'PUT')!;
    expect(put.body).toEqual({
      name: 'Office 2',
      url: portal.url,
      mac: portal.mac,
      serial: 'SER',
      device_id: '',
      device_id2: '',
      signature: '',
      login: '',
      timezone: 'UTC',
      stb_model: '',
      detected_model: 'MAG254',
    });
    expect(writes(calls)).toEqual(['POST /api/portals/test', 'PUT /api/portals/3', 'POST /api/portals/3/sync']);
    expect(calls.find((c) => c.path === '/api/portals/3/sync')!.body).toEqual({});
    expect(localStorage.getItem('lumen.portal')).toBe('3');
  });

  test('editing sends a new password when one is typed; plain portals start with advanced closed', async () => {
    const { calls } = setup(<PortalForm />, {
      route: '/settings/portals/1',
      path: '/settings/portals/:id',
      portals: [makePortal()],
      routes: { 'PUT /api/portals/1': makePortal(), 'POST /api/portals/1/sync': {} },
    });
    expect(screen.getByRole('heading', { name: 'Edit Mock' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Device identity/ }));
    expect(field('Password')).toHaveAttribute('placeholder', '');
    fill('Password', 'new-secret');
    fireEvent.click(screen.getByRole('button', { name: 'Save & resync' }));
    await screen.findByTestId('other-route');
    expect(calls.find((c) => c.method === 'PUT')!.body.password).toBe('new-secret');
  });

  test('a chosen STB model wins over the one a test detected; Auto shows the model in use', async () => {
    const { calls } = setup(<PortalForm />, {
      route: '/settings/portals/1',
      path: '/settings/portals/:id',
      portals: [makePortal({ detected_model: 'MAG270' })],
      routes: {
        'POST /api/portals/test': { apiUrl: 'http://a/', expiry: null, liveGroups: 1, serial: 'X', model: 'MAG270' },
        'PUT /api/portals/1': makePortal(),
        'POST /api/portals/1/sync': {},
      },
    });
    fireEvent.click(screen.getByRole('button', { name: /Device identity/ }));
    expect(screen.getByRole('option', { name: 'Auto (using MAG270)' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    await screen.findByText(/as MAG270/);
    fill('STB model', 'MAG322');
    fireEvent.click(screen.getByRole('button', { name: 'Save & resync' }));
    await screen.findByTestId('other-route');
    const body = calls.find((c) => c.method === 'PUT')!.body;
    expect(body.stb_model).toBe('MAG322');
    expect(body).not.toHaveProperty('detected_model');
  });

  test.each([
    ['device id', { device_id: 'DEV' }],
    ['login', { login: 'me' }],
    ['STB model', { stb_model: 'MAG270' }],
  ])('advanced section opens for a portal with a custom %s', (_, over) => {
    setup(<PortalForm />, { route: '/settings/portals/1', path: '/settings/portals/:id', portals: [makePortal(over)] });
    expect(screen.getByLabelText('Serial number')).toBeInTheDocument();
  });

  test('an unknown portal id falls back to adding a new portal', () => {
    setup(<PortalForm />, { route: '/settings/portals/99', path: '/settings/portals/:id', portals: [makePortal()] });
    expect(screen.getByRole('heading', { name: 'Add portal' })).toBeInTheDocument();
    expect(field('Portal URL').value).toBe('');
  });

  test('shows save errors and stays on the form, then a retry succeeds', async () => {
    let fail = true;
    const { calls } = setup(<PortalForm />, {
      route: '/settings/portals/new',
      path: '/settings/portals/new',
      routes: { 'POST /api/portals': () => (fail ? reply(409, { error: 'Portal already exists' }) : makePortal({ id: 4 })) },
    });
    fill('Portal URL', 'http://c/c/');
    fill('MAC address', '00:1A:79:00:00:04');
    fireEvent.submit(field('Portal URL').closest('form')!);
    expect(await screen.findByText('Portal already exists')).toHaveClass('err');
    expect(screen.getByRole('button', { name: 'Save & sync' })).toBeEnabled();
    expect(screen.queryByTestId('other-route')).not.toBeInTheDocument();
    expect(writes(calls)).toEqual(['POST /api/portals']);
    expect(localStorage.getItem('lumen.portal')).toBeNull();

    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Save & sync' }));
    expect(screen.queryByText('Portal already exists')).not.toBeInTheDocument();
    expect(await screen.findByTestId('other-route')).toBeInTheDocument();
    expect(localStorage.getItem('lumen.portal')).toBe('4');
  });
});
