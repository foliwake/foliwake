// @ts-check
// Serves the BUILT dashboard (dist/admin-ui or --dir) together with the
// fixture API, with the production response headers (CSP
// `default-src 'self'; img-src 'self' blob:; frame-ancestors 'none'`, no-store, nosniff …).
// Used by `pnpm admin-ui:preview` and the browser tests. Loopback only.
//
//   node admin-ui/dev/serve-built.js [--port 8099] [--dir dist/admin-ui] [--create]
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { SECURITY_HEADERS, createFixtureApi } from './fixture-api.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TYPES = /** @type {Record<string, string>} */ ({ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml' });

/**
 * @param {{ dir?: string, port?: number, token?: string, env?: Record<string, string>, delayMs?: number, createMode?: boolean }} [options]
 */
export async function startFixtureServer(options = {}) {
  const dir = path.resolve(options.dir ?? path.join(ROOT, 'dist/admin-ui'));
  const api = createFixtureApi(options);
  // Fixed file list from the Vite manifest (no path traversal possible).
  const manifest = JSON.parse(await readFile(path.join(dir, '.vite/manifest.json'), 'utf8'));
  const files = new Set(['index.html']);
  for (const entry of Object.values(manifest)) {
    const e = /** @type {{ file: string, css?: string[], assets?: string[] }} */ (entry);
    files.add(e.file);
    for (const f of [...(e.css ?? []), ...(e.assets ?? [])]) files.add(f);
  }
  const server = createServer((req, res) => {
    void api.middleware(req, res, async () => {
      const url = new URL(req.url ?? '/', 'http://local.invalid');
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.statusCode = 405;
        return void res.end();
      }
      const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (!files.has(name)) {
        res.statusCode = 404;
        return void res.end('Not found');
      }
      const body = await readFile(path.join(dir, name));
      res.setHeader('Content-Type', TYPES[path.extname(name)] ?? 'application/octet-stream');
      if (name !== 'index.html') res.setHeader('Cache-Control', 'no-store');
      res.end(body);
    });
  });
  await new Promise((resolve) => server.listen(options.port ?? 0, '127.0.0.1', () => resolve(undefined)));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    api,
    port,
    origin: `http://127.0.0.1:${port}`,
    loginUrl: `http://127.0.0.1:${port}/auth/sign-in?token=${api.token}`,
    /** Signs in an organisation admin without installation authority. */
    orgAdminLoginUrl: `http://127.0.0.1:${port}/auth/sign-in?token=${api.orgAdminToken}`,
    close: () => new Promise((resolve) => server.close(() => resolve(undefined))),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (/** @type {string} */ name) => {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  const started = await startFixtureServer({
    port: Number(arg('--port') ?? 8099),
    dir: arg('--dir'),
    createMode: process.argv.includes('--create'),
  });
  console.log(`Foliwake admin UI (built) with the FIXTURE API — no real files, Git, buckets or services.\nOpen: ${started.loginUrl}`);
}
