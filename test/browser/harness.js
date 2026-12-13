// Tiny static test server for the browser tests.
// Serves the real scripts/, components/ and styles/ from the project root,
// in-memory test pages, and per-test overrides (status, body, delay/hold).
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };
const ASSET_PREFIXES = ['/scripts/', '/components/', '/styles/'];

// Body HTML from content-components.md §4.4 and §10 (F11).
export const F01_BODY = `
<h1>Welcome</h1>
<p>This is an ordinary paragraph with <a href="/questions">a link</a>.</p>
<div data-component="hero" class="hero">
  <h2 data-field="title">Learn at your own pace</h2>
  <p data-field="description">Short lessons and clear explanations.</p>
  <img data-field="image" src="/media/images/road.jpg" alt="A road through the countryside">
</div>`;

export const F02_BODY = `
<h1>Questions</h1>
<div data-component="accordion" class="accordion">
  <div data-field="items">
    <details data-item>
      <summary data-field="title">Can I study offline?</summary>
      <p data-field="answer">The first version runs locally on your computer.</p>
    </details>
    <details data-item>
      <summary data-field="title">When are my edits published?</summary>
      <p data-field="answer">Only when you explicitly publish the page.</p>
    </details>
  </div>
</div>`;

export const F11_BODY = `
<h1>Help</h1>
<div data-component="hero" class="hero">
  <h2 data-field="title">We are here to help</h2>
</div>
<h2>Studying</h2>
<div data-component="accordion" class="accordion">
  <h2 data-field="title">Studying</h2>
  <div data-field="items">
    <details data-item>
      <summary data-field="title">Can I study offline?</summary>
      <p data-field="answer">Yes.</p>
    </details>
  </div>
</div>
<p>Prose between components stays prose.</p>
<div data-component="accordion" class="accordion">
  <div data-field="items">
    <details data-item>
      <summary data-field="title">Who can see drafts?</summary>
      <p data-field="answer">Only you, on your computer.</p>
    </details>
  </div>
</div>`;

// §9 local shell. `scripts` lets a test include the loader more than once;
// `head` is extra markup after the global stylesheet (component CSS links).
export function shell(body, { env = 'local', contract = '2', title = 'Test', scripts = ['/scripts/components.js'], head = '' } = {}) {
  const scriptTags = scripts.map((src) => `  <script type="module" src="${src}"></script>`).join('\n');
  return `<!doctype html>
<html lang="en" data-env="${env}" data-html-contract="${contract}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <link rel="stylesheet" href="/styles/styles.css">
${head ? `${head}\n` : ''}${scriptTags}
</head>
<body>
  <main>
${body}
  </main>
</body>
</html>`;
}

export async function startServer() {
  const pages = new Map();
  const overrides = new Map(); // exact pathname+search → { status, body, type, hold }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const key = url.pathname + url.search;
    res.setHeader('Cache-Control', 'no-store');
    try {
      const override = overrides.get(key);
      if (override) {
        if (override.hold) {
          const result = await override.hold.promise;
          return send(res, result.status ?? 200, result.type ?? override.type, result.body ?? override.body);
        }
        if (override.location) res.setHeader('Location', override.location);
        return send(res, override.status ?? 200, override.type, override.body);
      }
      if (pages.has(url.pathname)) return send(res, 200, 'text/html; charset=utf-8', pages.get(url.pathname));
      if (url.pathname.startsWith('/media/')) return send(res, 200, 'image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      if (ASSET_PREFIXES.some((p) => url.pathname.startsWith(p)) && !url.pathname.includes('..')) {
        const ext = path.extname(url.pathname);
        if (TYPES[ext]) {
          const file = path.join(projectRoot, url.pathname);
          const body = await readFile(file).catch(() => null);
          if (body) return send(res, 200, TYPES[ext], body);
        }
      }
      send(res, 404, 'text/plain', 'not found');
    } catch (error) {
      send(res, 500, 'text/plain', String(error));
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  return {
    origin,
    setPage(pathname, html) { pages.set(pathname, html); return origin + pathname; },
    // `location` makes a redirect (with a 3xx status).
    override(key, { status = 200, body = '', type = typeFor(key), location } = {}) {
      overrides.set(key, { status, body, type, location });
    },
    // Holds the response for `key` until release({status, body}) is called.
    // Without a body, the real file is served on release.
    hold(key) {
      let release;
      const promise = new Promise((resolve) => { release = resolve; });
      const entry = { hold: { promise }, type: typeFor(key), body: '' };
      overrides.set(key, entry);
      return async ({ status = 200, body } = {}) => {
        const real = body ?? await readFile(path.join(projectRoot, key.split('?')[0])).catch(() => '');
        release({ status, body: real });
      };
    },
    reset() { overrides.clear(); pages.clear(); },
    close() {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

function typeFor(key) {
  return TYPES[path.extname(key.split('?')[0])] ?? 'text/plain';
}

function send(res, status, type, body) {
  res.writeHead(status, { 'Content-Type': type });
  res.end(body);
}

// Paths requested after the page HTML, ignoring the browser's favicon probe.
export function requestedPaths(requests, pageUrl) {
  return requests
    .filter((u) => u !== pageUrl)
    .map((u) => { const x = new URL(u); return x.pathname + x.search; })
    .filter((p) => p !== '/favicon.ico');
}

// Waits until no [data-component] root is still "loading".
export async function waitForSettled(page) {
  await page.waitForFunction(() => {
    const roots = [...document.querySelectorAll('[data-component]')];
    return roots.length > 0 && roots.every((r) => {
      const s = r.getAttribute('data-component-status');
      return s === 'ready' || s === 'error';
    });
  });
}

export function statuses(page) {
  return page.$$eval('[data-component]', (roots) => roots.map((r) => r.getAttribute('data-component-status')));
}
