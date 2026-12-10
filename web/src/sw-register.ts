/** Registers public/sw.js in production builds (it caches the app shell for offline use). */
export function registerServiceWorker(nav: Navigator = navigator, prod = import.meta.env.PROD) {
  if (!prod || !('serviceWorker' in nav)) return;
  nav.serviceWorker.register('/sw.js').catch(() => {});
}
