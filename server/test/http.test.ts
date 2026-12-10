import { afterEach, expect, test, vi } from 'vitest';
import { HttpError, intParam, nowSec, sleep } from '../src/http.ts';

afterEach(() => {
  vi.useRealTimers();
});

test('HttpError carries a status code and message', () => {
  const err = new HttpError(418, 'teapot');
  expect(err).toBeInstanceOf(Error);
  expect(err.statusCode).toBe(418);
  expect(err.message).toBe('teapot');
});

test('nowSec returns whole unix seconds', () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_700_000_000_999);
  expect(nowSec()).toBe(1_700_000_000);
});

test('sleep resolves only after the given delay', async () => {
  vi.useFakeTimers();
  let done = false;
  const p = sleep(500).then(() => {
    done = true;
  });
  await vi.advanceTimersByTimeAsync(499);
  expect(done).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(done).toBe(true);
  await p;
});

test('intParam accepts positive integers (numbers or strings)', () => {
  expect(intParam('42')).toBe(42);
  expect(intParam(7, 'page')).toBe(7);
});

test.each([['0'], [-1], ['1.5'], ['abc'], [undefined], [null], ['']])('intParam rejects %j', (v) => {
  expect(() => intParam(v)).toThrow(HttpError);
  try {
    intParam(v);
  } catch (err) {
    expect((err as HttpError).statusCode).toBe(400);
    expect((err as HttpError).message).toBe('Invalid id');
  }
});

test('intParam uses the parameter name in its error', () => {
  expect(() => intParam('x', 'portal')).toThrow('Invalid portal');
});
