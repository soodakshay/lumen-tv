import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api } from '../api';
import type { AuthStatus, TotpEnrollment } from '../types';
import { Spinner } from './ui';

/**
 * The login screens: password first, then a code from an authenticator app. The first time (no authenticator set
 * up yet) the second screen shows the QR code and backup key to add one. `pending` comes from GET /api/auth.
 */
export function Login({ pending }: { pending: AuthStatus['pending'] }) {
  if (pending === 'enroll') return <Enroll />;
  if (pending === 'totp') return <CodeStep />;
  return <PasswordStep />;
}

function Screen({ children, onSubmit }: { children: ReactNode; onSubmit: (e: FormEvent) => void }) {
  return (
    <div className="login">
      <form className="form card" onSubmit={onSubmit}>
        {children}
      </form>
    </div>
  );
}

function PasswordStep() {
  const qc = useQueryClient();
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await api('/api/auth/login', { method: 'POST', json: { password } });
      qc.invalidateQueries();
    } catch (err: any) {
      setError(err.message);
    }
  };
  return (
    <Screen onSubmit={submit}>
      <h1>Lumen TV</h1>
      <label>
        Password
        <input type="password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
      </label>
      {error && <div className="notice err">{error}</div>}
      <button className="btn primary" type="submit">
        Sign in
      </button>
    </Screen>
  );
}

/** The code field and its submit logic, shared by the code step and enrollment. */
function useCode() {
  const qc = useQueryClient();
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);

  const send = async (value: string) => {
    if (busy.current) return;
    busy.current = true;
    setError(null);
    try {
      await api('/api/auth/totp', { method: 'POST', json: { code: value } });
      qc.removeQueries({ queryKey: ['auth-enroll'] }); // don't keep the secret around
      qc.invalidateQueries();
    } catch (err: any) {
      setError(err.message);
      setCode('');
      // A pending login that expired (or used up its tries) goes back to the password.
      qc.invalidateQueries({ queryKey: ['auth'] });
    } finally {
      busy.current = false;
    }
  };

  const field = (
    <label>
      Authenticator code
      <input
        className="code-input"
        type="text"
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9]*"
        placeholder="123456"
        autoFocus
        value={code}
        onChange={(e) => {
          const v = e.target.value.replace(/\D/g, '').slice(0, 6);
          setCode(v);
          // iOS fills the whole code at once (AutoFill from Passwords): send it without another tap.
          if (v.length === 6) void send(v);
        }}
      />
    </label>
  );
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void send(code);
  };
  return { field, error, submit, ready: code.length === 6 };
}

function StartOver() {
  const qc = useQueryClient();
  return (
    <button
      className="btn"
      type="button"
      onClick={async () => {
        await api('/api/auth/logout', { method: 'POST' });
        qc.invalidateQueries({ queryKey: ['auth'] });
      }}
    >
      Start over
    </button>
  );
}

function CodeStep() {
  const { field, error, submit, ready } = useCode();
  return (
    <Screen onSubmit={submit}>
      <h1>Lumen TV</h1>
      <p className="hint">Enter the 6-digit code from your authenticator app.</p>
      {field}
      {error && <div className="notice err">{error}</div>}
      <button className="btn primary" type="submit" disabled={!ready}>
        Verify
      </button>
      <StartOver />
    </Screen>
  );
}

function Enroll() {
  const setup = useQuery({
    queryKey: ['auth-enroll'],
    networkMode: 'always',
    retry: false,
    queryFn: () => api<TotpEnrollment>('/api/auth/enroll'),
  });
  const { field, error, submit, ready } = useCode();
  const [copied, setCopied] = useState<string | null>(null);

  if (setup.isPending) return <Spinner />;
  if (setup.error) {
    return (
      <div className="login">
        <div className="form card">
          <h1>Two-factor login</h1>
          <div className="notice err">{setup.error.message}</div>
          <StartOver />
        </div>
      </div>
    );
  }
  const s = setup.data;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(s.secret);
      setCopied('Copied');
    } catch {
      setCopied("Couldn't copy: select the key instead");
    }
  };
  return (
    <Screen onSubmit={submit}>
      <h1>Set up two-factor login</h1>
      <p className="hint">
        Scan this QR code with an authenticator app (Apple Passwords, Google Authenticator, 1Password…), then enter the 6-digit code it
        shows. On this iPhone, tap <b>Add to an authenticator app</b> instead.
      </p>
      <img className="totp-qr" src={s.qr} alt="QR code for your authenticator app" width={200} height={200} />
      <a className="btn" href={s.otpauthUrl}>
        Add to an authenticator app
      </a>
      <div className="totp-key">
        <span className="hint">Backup key (enter it by hand if you can't scan)</span>
        <code aria-label="Backup key">{s.grouped}</code>
        <button className="btn small" type="button" onClick={copy}>
          {copied ?? 'Copy key'}
        </button>
      </div>
      <p className="hint">Keep the backup key somewhere safe. It's shown only until you confirm.</p>
      {field}
      {error && <div className="notice err">{error}</div>}
      <button className="btn primary" type="submit" disabled={!ready}>
        Confirm
      </button>
      <StartOver />
    </Screen>
  );
}
