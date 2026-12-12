import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import App from '../../src/App';
import { Login } from '../../src/components/Login';
import type { AuthStatus } from '../../src/types';
import { type ApiCall, makePortal, mockApi, newQueryClient, reply } from '../utils';

vi.mock('../../src/pages/LivePage', () => ({ LivePage: () => <div>LivePage</div> }));

const enrollment = {
  secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
  grouped: 'GEZD GNBV GY3T QOJQ GEZD GNBV GY3T QOJQ',
  otpauthUrl: 'otpauth://totp/Lumen%20TV:localhost?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=Lumen%20TV&algorithm=SHA1&digits=6&period=30',
  qr: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
};

afterEach(() => window.history.pushState({}, '', '/'));

function renderApp() {
  const client = newQueryClient();
  return { client, ...render(<QueryClientProvider client={client}><App /></QueryClientProvider>) };
}

function renderLogin(pending: AuthStatus['pending']) {
  const client = newQueryClient();
  return { client, ...render(<QueryClientProvider client={client}><Login pending={pending} /></QueryClientProvider>) };
}

/** A fake server: password "hunter2", authenticator code "123456". */
function fakeServer({ enrolled = false } = {}) {
  const state = { pending: null as null | 'enroll' | 'totp', ok: false, enrolled };
  const calls = mockApi({
    'GET /api/auth': (): AuthStatus => ({ required: true, ok: state.ok, pending: state.pending }),
    'POST /api/auth/login': (c: ApiCall) => {
      if (c.body.password !== 'hunter2') return reply(401, { error: 'Wrong password' });
      state.pending = state.enrolled ? 'totp' : 'enroll';
      return { ok: false, next: state.pending };
    },
    'GET /api/auth/enroll': () => (state.pending ? enrollment : reply(401, { error: 'Sign-in expired. Enter your password again.' })),
    'POST /api/auth/totp': (c: ApiCall) => {
      if (!state.pending) return reply(401, { error: 'Sign-in expired. Enter your password again.' });
      if (c.body.code !== '123456') return reply(401, { error: 'Wrong code' });
      state.pending = null;
      state.ok = true;
      state.enrolled = true;
      return { ok: true };
    },
    'POST /api/auth/logout': () => {
      state.pending = null;
      return { ok: true };
    },
    'GET /api/portals': [makePortal()],
  });
  return { state, calls };
}

const codeInput = () => screen.findByLabelText('Authenticator code');

describe('two-factor login', () => {
  test('first login: password, then the enrollment screen with QR, backup key and code', async () => {
    const { calls } = fakeServer();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    renderApp();
    await userEvent.type(await screen.findByLabelText('Password'), 'hunter2{Enter}');

    expect(await screen.findByRole('heading', { name: 'Set up two-factor login' })).toBeInTheDocument();
    expect(screen.getByAltText('QR code for your authenticator app')).toHaveAttribute('src', enrollment.qr);
    expect(screen.getByRole('link', { name: 'Add to an authenticator app' })).toHaveAttribute('href', enrollment.otpauthUrl);
    expect(screen.getByLabelText('Backup key')).toHaveTextContent(enrollment.grouped);

    const input = await codeInput();
    expect(input).toHaveAttribute('inputmode', 'numeric');
    expect(input).toHaveAttribute('autocomplete', 'one-time-code');
    expect(input).toHaveFocus();

    await userEvent.click(screen.getByRole('button', { name: 'Copy key' }));
    expect(writeText).toHaveBeenCalledWith(enrollment.secret);
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeDisabled();

    // A wrong code shows the error and clears the field; non-digits are dropped; 6 digits send at once.
    await userEvent.type(input, '12-34 50');
    expect(await screen.findByText('Wrong code')).toHaveClass('notice', 'err');
    expect(input).toHaveValue('');
    await userEvent.type(input, '123456');
    expect(await screen.findByText('LivePage')).toBeInTheDocument();
    expect(calls.filter((c) => c.path === '/api/auth/totp').map((c) => c.body)).toEqual([{ code: '123450' }, { code: '123456' }]);
    delete (navigator as any).clipboard;
  });

  test('later logins: password, then the code screen only', async () => {
    const { calls } = fakeServer({ enrolled: true });
    renderApp();
    await userEvent.type(await screen.findByLabelText('Password'), 'hunter2{Enter}');
    const input = await codeInput();
    expect(screen.getByText('Enter the 6-digit code from your authenticator app.')).toBeInTheDocument();
    expect(screen.queryByAltText('QR code for your authenticator app')).not.toBeInTheDocument();
    expect(calls.some((c) => c.path === '/api/auth/enroll')).toBe(false);
    await userEvent.type(input, '123456');
    expect(await screen.findByText('LivePage')).toBeInTheDocument();
  });

  test('the Verify button sends the code too, once even when pressed during a send', async () => {
    let release!: () => void;
    const calls = mockApi({
      'POST /api/auth/totp': () => new Promise((r) => (release = () => r({ ok: true }))),
      'GET /api/auth': { required: true, ok: false, pending: 'totp' },
    });
    renderLogin('totp');
    const input = await codeInput();
    await userEvent.type(input, '123456'); // sends
    await userEvent.click(screen.getByRole('button', { name: 'Verify' })); // ignored while sending
    release();
    await waitFor(() => expect(calls.filter((c) => c.path === '/api/auth/totp')).toHaveLength(1));
    // After it finished, Verify sends again.
    await userEvent.click(screen.getByRole('button', { name: 'Verify' }));
    await waitFor(() => expect(calls.filter((c) => c.path === '/api/auth/totp')).toHaveLength(2));
    release();
  });

  test('an expired sign-in goes back to the password screen', async () => {
    const { state } = fakeServer({ enrolled: true });
    renderApp();
    await userEvent.type(await screen.findByLabelText('Password'), 'hunter2{Enter}');
    const input = await codeInput();
    state.pending = null; // five minutes pass
    await userEvent.type(input, '123456');
    expect(await screen.findByLabelText('Password')).toBeInTheDocument();
  });

  test('Start over drops the pending login', async () => {
    const { calls } = fakeServer({ enrolled: true });
    renderApp();
    await userEvent.type(await screen.findByLabelText('Password'), 'hunter2{Enter}');
    await codeInput();
    await userEvent.click(screen.getByRole('button', { name: 'Start over' }));
    expect(await screen.findByLabelText('Password')).toBeInTheDocument();
    expect(calls.filter((c) => c.path === '/api/auth/logout')).toHaveLength(1);
  });

  test('enrollment: a copy that fails says so', async () => {
    mockApi({ 'GET /api/auth/enroll': enrollment });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.reject(new Error('denied')) } });
    renderLogin('enroll');
    await userEvent.click(await screen.findByRole('button', { name: 'Copy key' }));
    expect(await screen.findByRole('button', { name: "Couldn't copy: select the key instead" })).toBeInTheDocument();
    delete (navigator as any).clipboard;
  });

  test('enrollment: an error loading the secret shows it with Start over', async () => {
    const calls = mockApi({
      'GET /api/auth/enroll': reply(409, { error: 'An authenticator is already set up' }),
      'POST /api/auth/logout': { ok: true },
    });
    const { client } = renderLogin('enroll');
    expect(screen.getByLabelText('Loading')).toBeInTheDocument();
    expect(await screen.findByText('An authenticator is already set up')).toHaveClass('notice', 'err');
    const spy = vi.spyOn(client, 'invalidateQueries');
    await userEvent.click(screen.getByRole('button', { name: 'Start over' }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith({ queryKey: ['auth'] }));
    expect(calls.filter((c) => c.path === '/api/auth/logout')).toHaveLength(1);
  });

  test('a confirmed enrollment forgets the secret on this device', async () => {
    mockApi({ 'GET /api/auth/enroll': enrollment, 'POST /api/auth/totp': { ok: true } });
    const { client } = renderLogin('enroll');
    await userEvent.type(await codeInput(), '123456');
    await waitFor(() => expect(client.getQueryData(['auth-enroll'])).toBeUndefined());
  });
});
