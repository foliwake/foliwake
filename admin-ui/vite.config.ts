// Vite config of the Foliwake admin dashboard.
//
//   pnpm admin:dev                       → dev server with the fixture API (admin-ui/dev/fixture-api.js)
//   FOLIWAKE_ADMIN_API=http://127.0.0.1:8099 pnpm admin:dev
//                                        → dev server proxying /api to a running `foliwake admin`
//   pnpm admin-ui:build                  → dist/admin-ui/ (hashed assets, manifest, no inline scripts)
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

import { createFixtureApi } from './dev/fixture-api.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const target = process.env.FOLIWAKE_ADMIN_API;

function fixtureApi(): Plugin {
  return {
    name: 'foliwake-fixture-api',
    apply: 'serve',
    configureServer(server) {
      const api = createFixtureApi({ token: process.env.FOLIWAKE_FIXTURE_TOKEN });
      server.middlewares.use((req, res, next) => void api.middleware(req, res, next));
      server.httpServer?.once('listening', () => {
        const address = server.httpServer?.address();
        const port = typeof address === 'object' && address ? address.port : 5173;
        server.config.logger.info(`\n  Fixture API (no real files, Git, buckets or services). Sign in:\n  http://127.0.0.1:${port}/auth/sign-in?token=${api.token}\n`);
      });
    },
  };
}

export default defineConfig({
  root: here,
  base: '/',
  // Tailwind runs for the dashboard only: no other build (starters, block kit, sites) loads this plugin.
  plugins: [react(), tailwindcss(), ...(target ? [] : [fixtureApi()])],
  resolve: { alias: { '@': path.resolve(here, 'src') } },
  server: {
    host: '127.0.0.1',
    port: Number(process.env.FOLIWAKE_ADMIN_UI_PORT ?? 5173),
    strictPort: false,
    proxy: target
      ? {
          '/api': {
            target,
            changeOrigin: true,
            // The admin server accepts mutations only from its own origin (§2).
            // In development the browser's origin is the Vite server, so the
            // proxy presents the admin listener's origin instead.
            configure(proxy) {
              proxy.on('proxyReq', (proxyReq) => {
                if (proxyReq.getHeader('origin')) proxyReq.setHeader('origin', new URL(target).origin);
              });
            },
          },
        }
      : undefined,
  },
  build: {
    outDir: path.resolve(here, '../dist/admin-ui'),
    emptyOutDir: true,
    manifest: true,
    sourcemap: false,
    // No data: URIs and no inline <script>: the admin CSP is `default-src 'self'`.
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    cssCodeSplit: false,
    // The licences of the libraries in the bundle ship with it: .vite/license.md, beside the manifest.
    license: true,
  },
});
