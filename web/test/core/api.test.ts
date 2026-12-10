import { afterEach, describe, expect, test, vi } from 'vitest';
import { ApiError, api, img, parseJson } from '../../src/api';
import { type ApiCall, mockApi, reply } from '../utils';

describe('api()', () => {
  test('GET returns parsed JSON and sends same-origin credentials without a body', async () => {
    mockApi({ 'GET /api/thing': { a: 1 } });
    await expect(api('/api/thing')).resolves.toEqual({ a: 1 });
    const [, init] = vi.mocked(fetch).mock.calls[0];
    expect(init).toMatchObject({ credentials: 'same-origin', headers: {}, body: undefined });
  });

  test('json bodies are serialised with a content-type, extra headers and options pass through', async () => {
    const calls = mockApi({ 'POST /api/thing': (c: ApiCall) => ({ echo: c.body }) });
    const res = await api('/api/thing', { method: 'POST', json: { x: 2 }, headers: { 'x-extra': '1' } });
    expect(res).toEqual({ echo: { x: 2 } });
    expect(calls[0]).toMatchObject({ method: 'POST', body: { x: 2 } });
    const [, init] = vi.mocked(fetch).mock.calls[0];
    expect(init?.headers).toEqual({ 'content-type': 'application/json', 'x-extra': '1' });
  });

  test('non-JSON responses come back as text', async () => {
    mockApi({ 'GET /api/text': () => new Response('hello', { status: 200, headers: { 'content-type': 'text/plain' } }) });
    await expect(api('/api/text')).resolves.toBe('hello');
  });

  test('responses without a content-type come back as text', async () => {
    mockApi({ 'GET /api/empty': () => new Response(null, { status: 204 }) });
    await expect(api('/api/empty')).resolves.toBe('');
  });

  test.each([
    ['error field', reply(400, { error: 'Bad thing' }), 'Bad thing'],
    ['message field', reply(400, { message: 'Bad message' }), 'Bad message'],
    ['null JSON body falls back to statusText', () => new Response('null', { status: 500, statusText: 'Server Error', headers: { 'content-type': 'application/json' } }), 'Server Error'],
    ['text body uses statusText', () => new Response('oops', { status: 502, statusText: 'Bad Gateway' }), 'Bad Gateway'],
    ['no statusText', () => new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } }), 'Request failed'],
  ])('errors: %s', async (_name, route, message) => {
    mockApi({ 'GET /api/x': route });
    const err = (await api('/api/x').catch((e: unknown) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err.message).toBe(message);
    expect(err.status).toBeGreaterThanOrEqual(400);
  });

  test('401 outside /api/auth broadcasts lumen:unauthorized', async () => {
    const onUnauth = vi.fn();
    window.addEventListener('lumen:unauthorized', onUnauth);
    mockApi({ 'GET /api/portals': reply(401, { error: 'Unauthorized' }), 'GET /api/auth': reply(401, { error: 'nope' }) });
    await expect(api('/api/portals')).rejects.toMatchObject({ status: 401, message: 'Unauthorized' });
    expect(onUnauth).toHaveBeenCalledTimes(1);
    await expect(api('/api/auth')).rejects.toMatchObject({ status: 401 });
    expect(onUnauth).toHaveBeenCalledTimes(1);
    window.removeEventListener('lumen:unauthorized', onUnauth);
  });
});

describe('img()', () => {
  afterEach(() => vi.unstubAllGlobals());

  test('returns undefined for missing urls', () => {
    expect(img(null)).toBeUndefined();
    expect(img(undefined)).toBeUndefined();
    expect(img('')).toBeUndefined();
  });

  test('passes urls through on an http page', () => {
    expect(img('http://cdn.example/a.png')).toBe('http://cdn.example/a.png');
  });

  test('proxies http images on an https page but leaves https ones alone', () => {
    vi.stubGlobal('location', { protocol: 'https:' });
    expect(img('http://cdn.example/a b.png')).toBe('/api/img?u=http%3A%2F%2Fcdn.example%2Fa%20b.png');
    expect(img('https://cdn.example/a.png')).toBe('https://cdn.example/a.png');
  });
});

describe('parseJson()', () => {
  test('parses, and falls back on empty or invalid input', () => {
    expect(parseJson('{"a":1}', null)).toEqual({ a: 1 });
    expect(parseJson(null, 'fb')).toBe('fb');
    expect(parseJson(undefined, 'fb')).toBe('fb');
    expect(parseJson('', 'fb')).toBe('fb');
    expect(parseJson('{oops', 'fb')).toBe('fb');
  });
});
