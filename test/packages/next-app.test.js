// Production-build test of the app packages: examples/next-app
// (`next build && next start`, cacheComponents on) against a real Foliwake origin (memory store, real
// publisher, plain/2) serving the demo site plus a foliwake-blocks/2 `scripts/blocks.js`. CSP (strategy A)
// enforced; zero violations through mount, client navigation and preview; blocks, chunks, CSS and media
// through the same-origin proxies; preload hints; the packaged 'use cache' read; no origin or credential
// name in the client bundle.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdir, readFile, rm, writeFile, mkdir, copyFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { startOrigin } from '@foliwake/origin/server';
import { checkPlainBody } from '@foliwake/server/html';
import { createPublisher } from '../../dist/publish/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { createWorkspace } from '../integration/helpers.js';
import { launchBrowser } from '../helpers/browser.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(HERE, '../../examples/next-app');
const DIST_DIR = '.next-test'; // fixed: Next adds the dist directory to tsconfig.json's include
const PREVIEW_TOKEN = `preview-${randomBytes(16).toString('hex')}`;
const AUTHOR_TOKEN = `author-${randomBytes(16).toString('hex')}`;
const done = (result) => assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

/** A counting pass-through in front of the live origin (to see what the app's cache saves). */
async function countingProxy(targetPort) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    const upstream = http.request({ host: '127.0.0.1', port: targetPort, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${targetPort}` } }, (up) => {
      res.writeHead(up.statusCode, up.headers);
      up.pipe(res);
    });
    upstream.on('error', () => { res.writeHead(502); res.end(); });
    req.pipe(upstream);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, seen, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

function run(command, args, opts) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`${command} ${args.join(' ')} exited ${code}\n${out.slice(-4000)}`))));
  });
}

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else yield full;
  }
}

describe('examples/next-app: production build against a Foliwake origin', { timeout: 900_000 }, () => {
  let workspace; let store; let publisher; let live; let preview; let proxy; let app; let appLog = ''; let base; let browser; let configFile; let bodies;
  const env = () => ({ ...process.env, FOLIWAKE_REMOTE: configFile, EXAMPLE_DIST_DIR: DIST_DIR, NEXT_TELEMETRY_DISABLED: '1', EXAMPLE_PREVIEW_TOKEN: PREVIEW_TOKEN, EXAMPLE_AUTHOR_TOKEN: AUTHOR_TOKEN });

  before(async () => {
    workspace = await createWorkspace();
    await copyFile(path.join(HERE, 'fixtures/blocks-site/blocks.js'), workspace.file('scripts/blocks.js'));
    await copyFile(path.join(HERE, 'fixtures/blocks-site/blocks-kit.js'), workspace.file('scripts/blocks-kit.js'));
    await mkdir(workspace.file('content/lessons'), { recursive: true });
    await copyFile(path.join(HERE, 'fixtures/blocks-site/lesson.md'), workspace.file('content/lessons/demo.md'));
    await workspace.commit('blocks module and a lesson');
    store = createMemoryStore();
    publisher = await createPublisher({ store, dbPath: path.join(workspace.cwd, '.foliwake', 'publisher.sqlite'), cwd: workspace.cwd, site: 'test', settleDelayMs: 5 });
    done(await publisher.init({ requestedBy: 'test' }));
    done(await publisher.publish({ pages: ['home', 'questions', 'help', 'demo-lesson'], requestedBy: 'test' }));
    done(await publisher.preview({ requestedBy: 'test' }));
    const listen = async (options) => {
      const server = await startOrigin({ store, site: 'test', port: 0, log() {}, ...options });
      return { port: server.address().port, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
    };
    live = await listen({ channel: 'live' });
    preview = await listen({ channel: 'preview', authToken: PREVIEW_TOKEN, defaultBranch: 'main' });
    proxy = await countingProxy(live.port);
    configFile = path.join(workspace.cwd, 'foliwake.remote.json');
    await writeFile(configFile, JSON.stringify({
      version: 2,
      site: 'test',
      live: { url: `http://127.0.0.1:${proxy.port}` },
      preview: { url: `http://127.0.0.1:${preview.port}`, auth: { type: 'basic', username: 'preview', passwordEnv: 'EXAMPLE_PREVIEW_TOKEN' } },
      app: { pages: ['/**'], blocks: { entry: 'scripts/blocks.js', eventPrefix: 'demo' } },
    }));
    bodies = {};
    for (const p of ['/index', '/questions', '/help', '/lessons/demo']) {
      const res = await fetch(`http://127.0.0.1:${live.port}${p}.plain.html`);
      bodies[p] = { status: res.status, codeRelease: res.headers.get('x-code-release'), html: await res.text() };
    }
    await run(process.execPath, [path.join(APP, 'node_modules/next/dist/bin/next'), 'build'], { cwd: APP, env: env() });
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    app = spawn(process.execPath, [path.join(APP, 'node_modules/next/dist/bin/next'), 'start', '-p', String(port), '-H', '127.0.0.1'], { cwd: APP, env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
    app.stdout.on('data', (d) => (appLog += d));
    app.stderr.on('data', (d) => (appLog += d));
    for (let i = 0; i < 150; i++) {
      try { await fetch(`${base}/`); break; } catch { await new Promise((r) => setTimeout(r, 200)); }
    }
    browser = await launchBrowser();
  });

  after(async () => {
    await browser?.close();
    app?.kill();
    await proxy?.close();
    await live?.close();
    await preview?.close();
    publisher?.close();
    await workspace?.remove();
    await rm(path.join(APP, DIST_DIR), { recursive: true, force: true });
  });

  async function newPage(context) {
    const page = await (context ?? browser).newPage();
    const record = { violations: [], failed: [], errors: [], code: [] };
    await page.exposeFunction('__violation', (v) => record.violations.push(v));
    await page.addInitScript(() => document.addEventListener('securitypolicyviolation', (e) => window.__violation(`${e.violatedDirective} ${e.blockedURI}`)));
    page.on('response', (r) => {
      const url = new URL(r.url());
      if (url.pathname.startsWith('/foliwake-code/')) record.code.push([r.status(), url.pathname.replace(/cd_[0-9a-f]+/, 'cd_…'), r.headers()['cache-control']]);
      if (r.status() >= 400 && !url.pathname.endsWith('favicon.ico')) record.failed.push(`${r.status()} ${url.pathname}`);
    });
    page.on('pageerror', (e) => record.errors.push(String(e)));
    return { page, record };
  }
  const mounted = (page) => page.waitForSelector('#blocks-status[data-status="ready"]:visible', { timeout: 20_000 });

  test('the engine bodies pass the page check and name their code release (plain/2)', () => {
    for (const [p, body] of Object.entries(bodies)) {
      assert.equal(body.status, 200, p);
      assert.match(body.codeRelease, /^cd_[0-9a-f]{64}$/, p);
      assert.doesNotThrow(() => checkPlainBody(body.html, p), p);
    }
  });

  test('live: CSP enforced, blocks mounted through the proxy with chunks and CSS, preload hints, events', async () => {
    const { page, record } = await newPage();
    const response = await page.goto(`${base}/pages/questions`);
    const csp = response.headers()['content-security-policy'];
    assert.match(csp, /script-src 'self' 'unsafe-inline'/);
    assert.doesNotMatch(csp, /127\.0\.0\.1|strict-dynamic/);
    await mounted(page);
    assert.equal(await page.locator('.accordion-toggle-all').count(), 1);
    const paths = record.code.map(([s, p]) => `${s} ${p}`);
    for (const p of ['scripts/blocks.js', 'scripts/blocks-kit.js', 'components/accordion/accordion.js', 'components/accordion/accordion.css']) {
      assert.ok(paths.includes(`200 /foliwake-code/cd_…/${p}`), `${p}: ${paths.join(', ')}`);
    }
    assert.ok(record.code.every(([, , cc]) => cc === 'public, max-age=31536000, immutable'));
    // The hints are in the server HTML, so the browser fetches them in parallel with it.
    const html = await (await fetch(`${base}/pages/questions`)).text();
    const linksIn = (rel) => [...html.matchAll(/<link [^>]*>/g)].map(([tag]) => tag).filter((tag) => tag.includes(`rel="${rel}"`)).map((tag) => /href="([^"]+)"/.exec(tag)[1].replace(/cd_[0-9a-f]+/, 'cd_…'));
    // Modules as preload as="script" (not modulepreload: a module record made before the import map would fail on `foliwake`).
    assert.deepEqual(linksIn('modulepreload'), []);
    const modules = [...html.matchAll(/<link [^>]*>/g)].map(([tag]) => tag).filter((tag) => tag.includes('rel="preload"') && tag.includes('as="script"')).map((tag) => /href="([^"]+)"/.exec(tag)[1].replace(/cd_[0-9a-f]+/, 'cd_…'));
    for (const p of ['scripts/blocks.js', 'scripts/blocks-kit.js', 'components/accordion/accordion.js']) assert.ok(modules.includes(`/foliwake-code/cd_…/${p}`), `${p} in ${modules.join(', ')}`);
    const kitPath = '/foliwake-code/cd_…/_foliwake/block-kit.js';
    assert.ok(modules.includes(kitPath), `the kit (bare specifier) in ${modules.join(', ')}`);
    // The kit imports lit-html.js lazily (dynamic import on the first render): not a static import, so no hint.
    const litPath = '/foliwake-code/cd_…/_foliwake/lit-html.js';
    assert.ok(!modules.includes(litPath), `no lit-html.js in ${modules.join(', ')}`);
    // The import map of the release's block-kit is in the server HTML, scoped to the release's code path.
    const map = /<script type="importmap" data-foliwake-code="(\/foliwake-code\/cd_[0-9a-f]+\/)">(.*?)<\/script>/.exec(html);
    assert.ok(map, 'the server renders the import map');
    assert.deepEqual(JSON.parse(map[2]), { scopes: { [map[1]]: { '@foliwake/block-kit': `${map[1]}_foliwake/block-kit.js` } } });
    assert.equal(await page.getAttribute('[data-foliwake-body]', 'data-block-kit'), '1.0.0', 'the blocks module imported `foliwake` through it');
    assert.equal(await page.locator('script[type="importmap"]').count(), 1, 'the client found the server\'s map and added none');
    const css = [...linksIn('preload'), ...linksIn('stylesheet')];
    assert.ok(css.includes('/foliwake-code/cd_…/components/accordion/accordion.css'), css.join(', '));
    await page.click('.accordion-toggle-all');
    await page.waitForFunction(() => document.querySelector('#event-log')?.textContent.includes('select'));
    assert.deepEqual(record.violations, []);
    assert.deepEqual(record.failed, []);
    assert.deepEqual(record.errors, []);
    await page.close();
  });

  test('the lesson with a question: question block mounted, its module hinted; links rewritten into the app', async () => {
    const { page, record } = await newPage();
    await page.goto(`${base}/pages/lessons/demo`);
    await mounted(page);
    assert.equal(await page.locator('[data-component="question"][data-component-status="ready"]').count(), 1);
    const lessonHtml = await (await fetch(`${base}/pages/lessons/demo`)).text();
    const hints = [...lessonHtml.matchAll(/<link [^>]*>/g)].map(([tag]) => tag).filter((tag) => tag.includes('rel="preload"') && tag.includes('as="script"')).map((tag) => /href="([^"]+)"/.exec(tag)[1]);
    assert.ok(hints.some((h) => h.endsWith('/components/question/question.js')), hints.join(', '));
    assert.ok(hints.some((h) => h.endsWith('/components/accordion/accordion.js')));
    assert.equal(await page.getAttribute('article a[href^="/pages/"]', 'href'), '/pages/questions');
    assert.deepEqual(record.violations, []);
    await page.close();
  });

  test('client navigation between pages and back: remount per page, zero violations', async () => {
    const { page, record } = await newPage();
    await page.goto(`${base}/`);
    await page.click('#to-questions');
    await page.waitForURL('**/pages/questions');
    await mounted(page);
    await page.click('header >> text=Help');
    await page.waitForURL('**/pages/help');
    await page.waitForFunction(() => [...document.querySelectorAll('article h1')].some((h) => h.checkVisibility() && h.textContent.includes('Help')));
    await mounted(page);
    await page.click('header >> text=Questions');
    await page.waitForURL('**/pages/questions');
    await page.waitForFunction(() => [...document.querySelectorAll('article h1')].some((h) => h.checkVisibility() && h.textContent.includes('Questions')));
    await mounted(page);
    // Next keeps visited routes hidden (Activity): count what is shown.
    assert.equal(await page.locator('.accordion-toggle-all:visible').count(), 1);
    assert.deepEqual(record.violations, []);
    assert.deepEqual(record.errors, []);
    await page.close();
  });

  test('media through the proxy; the image loads', async () => {
    const { page, record } = await newPage();
    await page.goto(`${base}/pages`);
    const src = await page.getAttribute('article img', 'src');
    assert.match(src, /^\/foliwake-media\/[0-9a-f]{64}\.jpg$/);
    await page.waitForFunction(() => [...document.querySelectorAll('article img')].every((img) => img.complete && img.naturalWidth > 0));
    assert.deepEqual(record.violations, []);
    assert.deepEqual(record.failed, []);
    await page.close();
  });

  test("the packaged 'use cache' read: a second request does not reach the origin", async () => {
    await fetch(`${base}/pages/help`).then((r) => r.text());
    const before = proxy.seen.filter((u) => u.startsWith('/help.plain.html')).length;
    await fetch(`${base}/pages/help`).then((r) => r.text());
    await fetch(`${base}/pages/help`).then((r) => r.text());
    assert.equal(proxy.seen.filter((u) => u.startsWith('/help.plain.html')).length, before);
    assert.ok(before >= 1);
  });

  test('preview: 404 without the author cookie; with it, preview code through the proxy, private, no-store', async () => {
    // notFound() inside the Suspense boundary of a partially prerendered route: the status is already sent
    // (200, noindex), the not-found UI is shown and nothing of the preview body is.
    const denied = await fetch(`${base}/preview/questions`);
    const deniedHtml = await denied.text();
    assert.match(deniedHtml, /could not be found|404/);
    assert.doesNotMatch(deniedHtml, /data-foliwake-body|Can I study offline/); // nor in the RSC payload of the document
    assert.match(deniedHtml, /<meta name="robots" content="noindex"\/?>/, 'the not-found answer (status 200 under PPR) is noindex');
    const codeDenied = await fetch(`${base}/foliwake-code/preview/${bodies['/questions'].codeRelease}/scripts/blocks.js`);
    assert.equal(codeDenied.status, 404);
    const context = await browser.newContext();
    await context.addCookies([{ name: 'example-author', value: AUTHOR_TOKEN, url: base }]);
    const { page, record } = await newPage(context);
    await page.goto(`${base}/`);
    await page.click('#to-preview');
    await page.waitForURL('**/preview/questions');
    await mounted(page);
    assert.ok(record.code.length > 0 && record.code.every(([s, p, cc]) => s === 200 && p.startsWith('/foliwake-code/preview/') && cc === 'private, no-store'), JSON.stringify(record.code));
    await page.goto(`${base}/preview/lessons/demo`);
    await mounted(page);
    assert.deepEqual(record.violations, []);
    assert.deepEqual(record.failed, []);
    await context.close();
  });

  test('a page outside the site is 404; no CSP report reached the app', async () => {
    const missing = await (await fetch(`${base}/pages/nope`)).text();
    assert.match(missing, /could not be found|404/);
    assert.doesNotMatch(missing, /data-foliwake-body/);
    assert.match(missing, /<meta name="robots" content="noindex"\/?>/);
    assert.doesNotMatch(appLog, /\[csp-report\]/);
  });

  test('the client bundle holds no origin, credential variable name or user name', async () => {
    const forbidden = [`127.0.0.1:${proxy.port}`, `127.0.0.1:${preview.port}`, 'EXAMPLE_PREVIEW_TOKEN', 'passwordEnv', PREVIEW_TOKEN, 'FOLIWAKE_APP_CONFIG'];
    let files = 0;
    for await (const file of walk(path.join(APP, DIST_DIR, 'static'))) {
      if (!file.endsWith('.js')) continue;
      files += 1;
      const text = await readFile(file, 'utf8');
      for (const word of forbidden) assert.ok(!text.includes(word), `${word} in ${path.relative(APP, file)}`);
    }
    assert.ok(files > 0);
  });
});
