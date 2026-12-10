import { expect, test, vi } from 'vitest';
import { registerServiceWorker } from '../../src/sw-register';

test('registers /sw.js only in production builds that support it', async () => {
  const register = vi.fn(() => Promise.resolve());
  const nav = { serviceWorker: { register } } as unknown as Navigator;
  registerServiceWorker(nav, false);
  expect(register).not.toHaveBeenCalled();
  registerServiceWorker({} as Navigator, true);
  registerServiceWorker(nav, true);
  expect(register).toHaveBeenCalledWith('/sw.js');
  // A failed registration is ignored.
  register.mockReturnValueOnce(Promise.reject(new Error('insecure')));
  registerServiceWorker(nav, true);
  await Promise.resolve();
  // Default arguments: the test build is not production.
  registerServiceWorker();
});
