import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { useRef } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { captionTiming, useCaptionsAvailable, useLiveCaptions } from '../../src/captions';
import { mockApi, newQueryClient, reply, type ApiCall } from '../utils';

type Src = { downloadId: string } | { sessionId: string } | null;
let api: { onTime: (t: number) => void };

function Harness({ enabled, source, onGone }: { enabled: boolean; source: Src; onGone?: () => void }) {
  const ref = useRef<HTMLVideoElement>(null);
  const c = useLiveCaptions(enabled, source, ref, undefined, onGone);
  api = c;
  return (
    <div>
      <video ref={ref} />
      <p data-testid="text">{c.text}</p>
      <p data-testid="status">{c.status ?? ''}</p>
    </div>
  );
}
const show = (props: { enabled: boolean; source: Src; onGone?: () => void }) => {
  const client = newQueryClient();
  const ui = (p: typeof props) => (
    <QueryClientProvider client={client}>
      <Harness {...p} />
    </QueryClientProvider>
  );
  const r = render(ui(props));
  return { ...r, update: (p: typeof props) => r.rerender(ui(p)) };
};
const text = () => screen.getByTestId('text').textContent;
const status = () => screen.getByTestId('status').textContent;
const tick = () => act(() => vi.advanceTimersByTimeAsync(captionTiming.pollMs));

beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => vi.useRealTimers());

test('starts at the video position, polls cues and shows the one playing now', async () => {
  let n = 0;
  const calls = mockApi({
    'POST /api/captions': () => ({ id: `j${++n}` }),
    'GET /api/captions/j1': (c: ApiCall) =>
      Number(c.url.searchParams.get('after')) === 0
        ? { status: 'running', error: null, from: 30, at: 50, cues: [{ start: 30, end: 33, text: 'Hello' }, { start: 33, end: 36, text: 'there' }] }
        : { status: 'running', error: null, from: 30, at: 60, cues: [{ start: 33, end: 36, text: 'there' }, { start: 40, end: 44, text: 'Later' }] },
    'DELETE /api/captions/j1': { ok: true },
  });
  const v = () => document.querySelector('video')!;
  const { update } = show({ enabled: false, source: { downloadId: 'd1' } });
  Object.defineProperty(v(), 'currentTime', { configurable: true, writable: true, value: 30 });
  update({ enabled: true, source: { downloadId: 'd1' } });
  await waitFor(() => expect(status()).toBe('Captions starting…'));
  await waitFor(() => expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ downloadId: 'd1', from: 30 }));
  await tick();
  expect(status()).toBe('');
  act(() => api.onTime(31));
  expect(text()).toBe('Hello');
  await tick(); // after=36: "there" isn't added twice
  act(() => api.onTime(34));
  expect(text()).toBe('there');
  act(() => api.onTime(41));
  expect(text()).toBe('Later');
  act(() => api.onTime(38));
  expect(text()).toBe('');

  update({ enabled: false, source: { downloadId: 'd1' } });
  await waitFor(() => expect(calls.some((c) => c.method === 'DELETE')).toBe(true));
  expect(text()).toBe('');
});

test('a seek back or far ahead restarts transcription there', async () => {
  let n = 0;
  const calls = mockApi({
    'POST /api/captions': () => ({ id: `j${++n}` }),
    'GET /api/captions/j1': { status: 'running', error: null, from: 0, at: 20, cues: [] },
    'DELETE /api/captions/j1': { ok: true },
    'DELETE /api/captions/j2': { ok: true },
  });
  show({ enabled: true, source: { sessionId: 's1' } });
  await waitFor(() => expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1));
  await tick();
  act(() => api.onTime(50)); // within at + 60
  expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  act(() => api.onTime(500));
  await waitFor(() => expect(calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([{ sessionId: 's1', from: 0 }, { sessionId: 's1', from: 500 }]));
  await waitFor(() => expect(calls.some((c) => c.method === 'DELETE' && c.path === '/api/captions/j1')).toBe(true));
  act(() => api.onTime(400)); // back before 500
  await waitFor(() => expect(calls.filter((c) => c.method === 'POST')).toHaveLength(3));
});

test('seeking clears the old line at once, and keeps what was transcribed: seeking back into it needs no restart', async () => {
  let n = 0;
  const calls = mockApi({
    'POST /api/captions': () => ({ id: `j${++n}` }),
    'GET /api/captions/j1': { status: 'running', error: null, from: 0, at: 20, cues: [{ start: 5, end: 8, text: 'Early' }, { start: 18, end: 24, text: 'Across' }] },
    'GET /api/captions/j2': { status: 'running', error: null, from: 500, at: 530, cues: [{ start: 500, end: 504, text: 'Far' }] },
    'DELETE /api/captions/j1': { ok: true },
    'DELETE /api/captions/j2': { ok: true },
  });
  const posts = () => calls.filter((c) => c.method === 'POST').map((c) => (c.body as { from: number }).from);
  show({ enabled: true, source: { sessionId: 's1' } });
  await waitFor(() => expect(posts()).toEqual([0]));
  await tick();
  act(() => api.onTime(6));
  expect(text()).toBe('Early');

  act(() => api.onTime(500)); // far ahead: restart, and the old line goes away now (even if paused)
  expect(text()).toBe('');
  act(() => api.onTime(500)); // still starting
  expect(text()).toBe('');
  await waitFor(() => expect(posts()).toEqual([0, 500]));
  await tick();
  act(() => api.onTime(501));
  expect(text()).toBe('Far');

  act(() => api.onTime(6)); // back into what the first job transcribed: shown at once, no restart
  expect(text()).toBe('Early');
  act(() => api.onTime(19)); // a cue running past the first job's end is kept up to it
  expect(text()).toBe('Across');
  expect(posts()).toEqual([0, 500]);

  act(() => api.onTime(21)); // past it: transcribed from here; what came after (500…) is dropped
  await waitFor(() => expect(posts()).toEqual([0, 500, 21]));
  act(() => api.onTime(502));
  await waitFor(() => expect(posts()).toEqual([0, 500, 21, 502]));
});

test('the line goes as soon as a seek starts, before the browser reports the new time', async () => {
  mockApi({
    'POST /api/captions': { id: 'j1' },
    'GET /api/captions/j1': { status: 'running', error: null, from: 0, at: 20, cues: [{ start: 0, end: 10, text: 'Hello' }] },
    'DELETE /api/captions/j1': { ok: true },
  });
  const { update } = show({ enabled: true, source: { downloadId: 'd1' } });
  await tick();
  act(() => api.onTime(5));
  expect(text()).toBe('Hello');
  const v = document.querySelector('video')!;
  Object.defineProperty(v, 'currentTime', { configurable: true, writable: true, value: 15 });
  fireEvent(v, new Event('seeking'));
  expect(text()).toBe('');
  update({ enabled: false, source: { downloadId: 'd1' } }); // off: seeks are not followed
  act(() => api.onTime(5));
  fireEvent(v, new Event('seeking'));
  expect(text()).toBe('');
});

test('a job that disappeared is started again; failures and refusals are shown', async () => {
  let n = 0;
  const calls = mockApi({
    'POST /api/captions': () => (++n === 3 ? reply(503, { error: 'Live captions are not installed on this server' }) : { id: `j${n}` }),
    'GET /api/captions/j1': () => reply(404, { error: 'Captions stopped' }),
    'GET /api/captions/j2': { status: 'failed', error: 'error: failed to load model', from: 0, at: 0, cues: [] },
    'DELETE /api/captions/j2': { ok: true },
  });
  show({ enabled: true, source: { downloadId: 'd1' } });
  await waitFor(() => expect(n).toBe(1));
  await tick();
  await waitFor(() => expect(n).toBe(2));
  await tick();
  expect(status()).toBe('Captions: error: failed to load model');
  act(() => api.onTime(999));
  await waitFor(() => expect(status()).toBe('Captions: Live captions are not installed on this server'));
  await tick(); // no job: nothing to poll
  expect(calls.filter((c) => c.path === '/api/captions/j2')).toHaveLength(2);
});

test('a play session that is gone (the server restarted) is reported, so the stream can be asked for again', async () => {
  mockApi({ 'POST /api/captions': reply(410, { error: 'Stream session expired' }) });
  const onGone = vi.fn();
  show({ enabled: true, source: { sessionId: 's1' }, onGone });
  await waitFor(() => expect(status()).toBe('Captions: Stream session expired'));
  expect(onGone).toHaveBeenCalledTimes(1);
  show({ enabled: true, source: { sessionId: 's2' } }); // nobody listening: just shown
  await waitFor(() => expect(screen.getAllByTestId('status').map((s) => s.textContent)).toEqual(['Captions: Stream session expired', 'Captions: Stream session expired']));
});

test('a play session replaced by a stream started elsewhere (409): shown, the stream is not asked for again', async () => {
  const msg = 'Another stream started on this portal (the provider allows one at a time).';
  mockApi({ 'POST /api/captions': reply(409, { error: msg }) });
  const onGone = vi.fn();
  show({ enabled: true, source: { sessionId: 's1' }, onGone });
  await waitFor(() => expect(status()).toBe(`Captions: ${msg}`));
  expect(onGone).not.toHaveBeenCalled();
});

test('a poll that answers after a restart is ignored', async () => {
  let resolvePoll!: (v: unknown) => void;
  let n = 0;
  mockApi({
    'POST /api/captions': () => ({ id: `j${++n}` }),
    'GET /api/captions/j1': () => new Promise((r) => (resolvePoll = r)),
    'GET /api/captions/j2': { status: 'running', error: null, from: 999, at: 1010, cues: [] },
    'DELETE /api/captions/j1': { ok: true },
  });
  show({ enabled: true, source: { downloadId: 'd1' } });
  await waitFor(() => expect(n).toBe(1));
  await tick(); // the poll of j1 is now in flight
  act(() => api.onTime(999)); // restart
  await waitFor(() => expect(n).toBe(2));
  resolvePoll({ status: 'running', error: null, from: 0, at: 5, cues: [{ start: 999, end: 1001, text: 'stale' }] });
  await act(() => Promise.resolve());
  act(() => api.onTime(1000));
  expect(text()).toBe('');
});

test('a start that answers after captions were turned off (or the source changed) is discarded', async () => {
  const pending: { resolve: (v: unknown) => void; reject: (e: unknown) => void }[] = [];
  const calls = mockApi({
    'POST /api/captions': () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
    'DELETE /api/captions/late': reply(500, { error: 'gone' }), // its failure is ignored
  });
  const { update } = show({ enabled: true, source: { downloadId: 'd1' } });
  await waitFor(() => expect(pending).toHaveLength(1));
  update({ enabled: true, source: { downloadId: 'd2' } }); // source changed mid-start
  await waitFor(() => expect(pending).toHaveLength(2));
  pending[0].resolve({ id: 'late' });
  await waitFor(() => expect(calls.some((c) => c.method === 'DELETE' && c.path === '/api/captions/late')).toBe(true));
  update({ enabled: false, source: { downloadId: 'd2' } }); // turned off mid-start
  pending[1].reject(new Error('Too late'));
  await act(() => Promise.resolve());
  expect(status()).toBe('');
  expect(calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([{ downloadId: 'd1', from: 0 }, { downloadId: 'd2', from: 0 }]);
});

test('a failed poll that answers after a restart does not restart again', async () => {
  let rejectPoll!: (e: unknown) => void;
  let n = 0;
  const calls = mockApi({
    'POST /api/captions': () => ({ id: `j${++n}` }),
    'GET /api/captions/j1': () => new Promise((_, rej) => (rejectPoll = rej)),
    'GET /api/captions/j2': { status: 'running', error: null, from: 999, at: 1010, cues: [] },
    'DELETE /api/captions/j1': { ok: true },
  });
  show({ enabled: true, source: { downloadId: 'd1' } });
  await waitFor(() => expect(n).toBe(1));
  await tick();
  act(() => api.onTime(999));
  await waitFor(() => expect(n).toBe(2));
  rejectPoll(new Error('Captions stopped'));
  await act(() => Promise.resolve());
  await tick();
  expect(calls.filter((c) => c.method === 'POST')).toHaveLength(2);
});

test('nothing happens without a source, or before a job exists', async () => {
  const calls = mockApi({});
  show({ enabled: true, source: null });
  act(() => api.onTime(5));
  show({ enabled: false, source: { downloadId: 'd1' } });
  act(() => api.onTime(5));
  await tick();
  expect(calls).toHaveLength(0);
});

test('useCaptionsAvailable', async () => {
  mockApi({ 'GET /api/captions': { available: true } });
  function A() {
    return <p>{String(useCaptionsAvailable())}</p>;
  }
  render(
    <QueryClientProvider client={newQueryClient()}>
      <A />
    </QueryClientProvider>,
  );
  expect(screen.getByText('false')).toBeInTheDocument();
  expect(await screen.findByText('true')).toBeInTheDocument();
});
