import { afterAll, expect, test } from 'vitest';
import { buildApp } from '../src/app.ts';
import { MOCK_MAC, startMockPortal } from './helpers/mockPortal.ts';

const portal = await startMockPortal();
afterAll(() => portal.close());

test('smoke: app + mock portal + sqlite', async () => {
  const app = await buildApp({ logger: false });
  const res = await app.inject({ method: 'POST', url: '/api/portals/test', payload: { url: portal.url, mac: MOCK_MAC } });
  expect(res.json()).toMatchObject({ ok: true, liveGroups: 3 });
  await app.close();
});
