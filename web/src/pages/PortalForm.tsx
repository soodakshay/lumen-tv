import { useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useNavigate, useParams } from 'react-router';
import { api } from '../api';
import { usePortal } from '../state';
import type { Portal } from '../types';

interface Form {
  name: string;
  url: string;
  mac: string;
  serial: string;
  device_id: string;
  device_id2: string;
  signature: string;
  login: string;
  password: string;
  timezone: string;
  stb_model: string;
}

/** Mirrors STB_MODELS in server/src/stalker.ts (the auto-detect order). */
export const STB_MODELS = ['MAG250', 'MAG270', 'MAG254', 'MAG256', 'MAG322', 'MAG424'];

const empty: Form = {
  name: '',
  url: '',
  mac: '',
  serial: '',
  device_id: '',
  device_id2: '',
  signature: '',
  login: '',
  password: '',
  timezone: '',
  stb_model: '',
};

export function PortalForm({ welcome }: { welcome?: boolean }) {
  const { id } = useParams();
  const { portals, setActive } = usePortal();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const existing = id ? portals.find((p) => String(p.id) === id) : undefined;
  const [form, setForm] = useState<Form>(() =>
    existing
      ? {
          ...empty,
          ...Object.fromEntries(Object.keys(empty).map((k) => [k, (existing as any)[k] ?? ''])),
          password: '',
        }
      : empty,
  );
  const [advanced, setAdvanced] = useState(Boolean(existing?.serial || existing?.device_id || existing?.login || existing?.stb_model));
  /** Box model the last successful test connected with; saved so the first sync needn't detect it again. */
  const [detected, setDetected] = useState<string | null>(null);
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  const set = (k: keyof Form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });

  const payload = () => {
    const body: Record<string, string> = { ...form };
    // On edit, an empty password field means "keep the saved one".
    if (existing && !form.password) delete body.password;
    if (detected && !form.stb_model) body.detected_model = detected;
    return body;
  };

  const test = async () => {
    setBusy('test');
    setResult(null);
    setDetected(null);
    try {
      const r = await api<{ apiUrl: string; expiry: string | null; liveGroups: number; serial: string; model: string }>('/api/portals/test', {
        method: 'POST',
        json: payload(),
      });
      setDetected(r.model);
      setResult({
        ok: true,
        text: `Connected via ${r.apiUrl} as ${r.model}. ${r.liveGroups} live groups.${r.expiry ? ` Expires: ${r.expiry}.` : ''}`,
      });
    } catch (e: any) {
      setResult({ ok: false, text: e.message });
    } finally {
      setBusy(null);
    }
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('save');
    setResult(null);
    try {
      let saved: Portal;
      if (existing) {
        saved = await api<Portal>(`/api/portals/${existing.id}`, { method: 'PUT', json: payload() });
        await api(`/api/portals/${saved.id}/sync`, { method: 'POST', json: {} });
      } else {
        saved = await api<Portal>('/api/portals', { method: 'POST', json: payload() });
      }
      setActive(saved.id);
      await qc.invalidateQueries({ queryKey: ['portals'] });
      navigate(existing ? '/settings' : '/live');
    } catch (err: any) {
      setResult({ ok: false, text: err.message });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="page narrow">
      {welcome ? (
        <div className="welcome">
          <h1>Welcome to Lumen TV</h1>
          <p>Add your Stalker portal to get started. You'll find these details in your provider's setup email or MAG box settings.</p>
        </div>
      ) : (
        <h1>{existing ? `Edit ${existing.name}` : 'Add portal'}</h1>
      )}
      <form className="form" onSubmit={save}>
        <label>
          Portal URL
          <input required value={form.url} onChange={set('url')} placeholder="http://example.com:8080/c/" inputMode="url" autoCapitalize="off" autoCorrect="off" />
        </label>
        <label>
          MAC address
          <input required value={form.mac} onChange={set('mac')} placeholder="00:1A:79:XX:XX:XX" autoCapitalize="characters" autoCorrect="off" />
        </label>
        <label>
          Name <span className="hint">optional</span>
          <input value={form.name} onChange={set('name')} placeholder="My provider" />
        </label>

        <button type="button" className="link-btn" onClick={() => setAdvanced(!advanced)}>
          {advanced ? '▾' : '▸'} Device identity & login (only if your provider requires them)
        </button>
        {advanced && (
          <div className="advanced">
            <label>
              STB model
              <select value={form.stb_model} onChange={set('stb_model')}>
                <option value="">Auto{existing?.detected_model ? ` (using ${existing.detected_model})` : ' (detect)'}</option>
                {STB_MODELS.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Serial number
              <input value={form.serial} onChange={set('serial')} placeholder="Auto-generated from MAC" autoCapitalize="characters" />
            </label>
            <label>
              Device ID
              <input value={form.device_id} onChange={set('device_id')} placeholder="Not sent unless set" autoCapitalize="characters" />
            </label>
            <label>
              Device ID 2
              <input value={form.device_id2} onChange={set('device_id2')} placeholder="Same as Device ID (not sent unless set)" autoCapitalize="characters" />
            </label>
            <label>
              Signature
              <input value={form.signature} onChange={set('signature')} placeholder="Auto-generated" autoCapitalize="characters" />
            </label>
            <label>
              Login
              <input value={form.login} onChange={set('login')} autoCapitalize="off" />
            </label>
            <label>
              Password
              <input
                type="password"
                value={form.password}
                onChange={set('password')}
                placeholder={existing?.has_password ? 'Saved — leave blank to keep' : ''}
              />
            </label>
            <label>
              Timezone
              <input value={form.timezone} onChange={set('timezone')} placeholder={Intl.DateTimeFormat().resolvedOptions().timeZone} />
            </label>
          </div>
        )}

        {result && <div className={`notice ${result.ok ? 'ok' : 'err'}`}>{result.text}</div>}

        <div className="actions">
          <button type="button" className="btn" onClick={test} disabled={!!busy || !form.url || !form.mac}>
            {busy === 'test' ? 'Testing…' : 'Test connection'}
          </button>
          <button type="submit" className="btn primary" disabled={!!busy}>
            {busy === 'save' ? 'Saving…' : existing ? 'Save & resync' : 'Save & sync'}
          </button>
        </div>
      </form>
    </div>
  );
}
