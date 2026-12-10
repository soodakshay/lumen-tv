import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

/** Writes /asset-list.json: every built file under /assets, for the service worker to keep offline. */
function assetList(): Plugin {
  return {
    name: 'lumen-asset-list',
    apply: 'build',
    generateBundle(_opts, bundle) {
      const files = Object.keys(bundle)
        .filter((f) => f.startsWith('assets/'))
        .map((f) => `/${f}`)
        .sort();
      this.emitFile({ type: 'asset', fileName: 'asset-list.json', source: JSON.stringify(files) });
    },
  };
}

const api = process.env.API_URL ?? 'http://localhost:8787';

export default defineConfig({
  plugins: [react(), assetList()],
  server: {
    host: true,
    port: 5173,
    proxy: {
      '/api': api,
      '/stream': api,
    },
  },
});
