import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { config } from '../src/config.ts';
import { sql } from '../src/db.ts';
import { describeAgent, notify, notifyLimits, recordLoginIp } from '../src/notify.ts';

const URL = 'https://ntfy.example.com/secret-topic';

beforeEach(() => {
  config.ntfyUrl = URL;
});
afterEach(() => {
  config.ntfyUrl = '';
  vi.restoreAllMocks();
  sql.run('DELETE FROM login_ips');
});

describe('notify', () => {
  test('does nothing without NTFY_URL', async () => {
    config.ntfyUrl = '';
    const f = vi.spyOn(globalThis, 'fetch');
    expect(await notify('t', 'b')).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  test('POSTs the body with Title and Tags headers and a timeout signal', async () => {
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'));
    expect(await notify('Title', 'Body', undefined, 'warning')).toBe(true);
    const [url, init] = f.mock.calls[0];
    expect(url).toBe(URL);
    expect(init).toMatchObject({ method: 'POST', body: 'Body', headers: { Title: 'Title', Tags: 'warning' } });
    expect(init!.signal).toBeInstanceOf(AbortSignal);
  });

  test('defaults the tag', async () => {
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'));
    await notify('T', 'B');
    expect((f.mock.calls[0][1]!.headers as Record<string, string>).Tags).toBe('lock');
  });

  test('a failing push is logged without the topic URL and never throws', async () => {
    const warn = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error(`connect failed to ${URL}`));
    expect(await notify('t', 'b', { warn })).toBe(false);
    expect(warn).toHaveBeenCalledWith({ err: 'connect failed to <ntfy>' }, 'ntfy push failed');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-topic');
  });

  test('a non-2xx answer and a non-Error rejection are failures; no logger is fine', async () => {
    const warn = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('no', { status: 500 }));
    expect(await notify('t', 'b', { warn })).toBe(false);
    expect(warn.mock.calls[0][0]).toEqual({ err: 'ntfy answered 500' });
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce('boom');
    expect(await notify('t', 'b', { warn })).toBe(false);
    expect(warn.mock.calls[1][0]).toEqual({ err: 'boom' });
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce('boom');
    expect(await notify('t', 'b')).toBe(false);
  });

  test('gives up after the timeout', async () => {
    notifyLimits.timeoutMs = 10;
    vi.spyOn(globalThis, 'fetch').mockImplementation((_u, init) => new Promise((_, rej) => init!.signal!.addEventListener('abort', () => rej(init!.signal!.reason))));
    expect(await notify('t', 'b')).toBe(false);
    notifyLimits.timeoutMs = 3000;
  });
});

describe('describeAgent', () => {
  test.each([
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18 Mobile/15E148 Safari/604.1', 'Safari on iOS'],
    ['Mozilla/5.0 (Linux; Android 14) Chrome/120.0 Mobile Safari/537.36', 'Chrome on Android'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Gecko/20100101 Firefox/130.0', 'Firefox on macOS'],
    ['Mozilla/5.0 (Windows NT 10.0) Chrome/120 Safari/537.36 Edg/120', 'Edge on Windows'],
    ['Mozilla/5.0 (X11; Linux x86_64) Chrome/120 Safari/537.36', 'Chrome on Linux'],
    ['curl/8.0', 'unknown browser on unknown OS'],
    [undefined, 'unknown browser on unknown OS'],
  ])('%s', (ua, label) => expect(describeAgent(ua)).toBe(label));
});

describe('recordLoginIp', () => {
  test('true for a new address, false after, and last_seen moves', () => {
    expect(recordLoginIp('203.0.113.9', 1000)).toBe(true);
    expect(recordLoginIp('203.0.113.9', 2000)).toBe(false);
    expect(sql.get('SELECT * FROM login_ips WHERE ip = ?', ['203.0.113.9'])).toEqual({ ip: '203.0.113.9', first_seen: 1000, last_seen: 2000 });
    expect(recordLoginIp('203.0.113.10')).toBe(true);
  });
});
