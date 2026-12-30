// Acceptance of the admin server + dashboard WITHOUT content-source integration.
//
// Every test drives a REAL `foliwake admin` process (temporary configuration
// files outside the process cwd, `--port 0`) through the system Chrome
// (playwright-core, channel chrome), or talks to it over HTTP where the UI is
// not the right level. Test names start with the acceptance criterion number
// (AC1–AC9) and, where relevant, the design decision (A–E, Q5, Q9).
//
// Storage: only `foliwake-test-p5d-*` buckets on the local SeaweedFS
// (127.0.0.1:8333) that this file creates (directly or through `foliwake
// init`) and deletes. When SeaweedFS is not reachable (or
// FOLIWAKE_SKIP_STORE=1) the store-dependent suites are SKIPPED with the reason;
// they never pass silently.
//
// Run: pnpm test:acceptance:5d
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { promisify } from 'node:util';

import { AwsClient } from 'aws4fetch';

import { launchBrowser } from '../helpers/browser.js';
import { CLI, ROOT, installAdminPlugins, request, signIn as apiSignIn, startAdmin, signInBrowser } from '../admin/helpers.js';
import { writeFixturePages } from '../sources/helpers.js';
import { deleteTestBucket, s3Environment } from '../store/helpers.js';
import { setupSite } from '../admin-ui/setup-helpers.js';

const run = promisify(execFile);
const storeEnv = await s3Environment();
const STORE_SKIP = storeEnv.skip
  ? 'NOT RUN: FOLIWAKE_SKIP_STORE=1 — the SeaweedFS-dependent dashboard acceptance tests were skipped'
  : storeEnv.unreachable
    ? `NOT RUN: SeaweedFS is not available — ${storeEnv.unreachable}`
    : false;
const ENDPOINT = storeEnv.config.endpoint.replace(/\/+$/, '');
// One prefix per run: AC5 compares every bucket of this run's prefix, and other runs share the store.
const PREFIX = `foliwake-test-p5d-${randomBytes(3).toString('hex')}-`;

// Secret values planted in the admin server's environment: they must never
// reach a response, the page, browser storage or the server's output.
const SENTINEL = `P5D-ACC-SENTINEL-${randomBytes(6).toString('hex')}`;
const SECRET_ENV = {
  P5D_ACC_PREVIEW_TOKEN: `${SENTINEL}-preview`,
  P5D_ACC_PURGE_TOKEN: `${SENTINEL}-purge`,
  P5D_ACC_BAD_ACCESS: `${SENTINEL}-access`,
  P5D_ACC_BAD_SECRET: `${SENTINEL}-secret`,
};

// Environment for CLI processes started by the tests: no inherited site/bucket selection.
const CLI_ENV = { ...process.env, ...SECRET_ENV, FOLIWAKE_SETTLE_DELAY_MS: '50', NODE_NO_WARNINGS: '1' };
for (const name of Object.keys(CLI_ENV)) if (/^FOLIWAKE_(S3_BUCKET|STATE_DIR|DB|CONFIG)$/.test(name)) delete CLI_ENV[name];

// ---------------------------------------------------------------- bookkeeping

const cleanups = [];
const admins = new Set();
const allowedOrigins = new Set();
const observed = []; // per page: console errors, external requests, CSP violations, API bodies, HTML snapshots
const adminOutputs = []; // every admin started here, so a failure line in its output can be shown with AC7
let browser;
let currentTest = '(no test)'; // the subtest that opened a page, so AC7 names it

beforeEach((t) => {
  currentTest = t.fullName ?? t.name;
});

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  for (const admin of admins) await admin.stop();
  for (const fn of cleanups.reverse()) await fn().catch(() => {});
});

async function admin(file, options = {}) {
  const a = await startAdmin(file, { ...options, env: { ...SECRET_ENV, ...options.env } });
  admins.add(a);
  adminOutputs.push(a);
  allowedOrigins.add(a.origin);
  const stop = a.stop;
  a.stop = async () => {
    admins.delete(a);
    return stop();
  };
  return a;
}

async function tempDir(label) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), `foliwake-p5d-acc-${label}-`)));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const json2 = (config) => `${JSON.stringify(config, null, 2)}\n`;
const sha = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

/** A site entry with one local folder source. */
function site(id, { bucket = `${PREFIX}unused-${id}`, endpoint = ENDPOINT, code = { root: `./code-${id}`, repository: null }, ...extra } = {}) {
  return {
    id,
    code,
    sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: `./content-${id}` } }],
    storage: { endpoint, bucket },
    stateDir: `./state/${id}`,
    liveHosts: [`${id}.localhost`],
    previewBaseHost: `preview.${id}.localhost`,
    ...extra,
  };
}

async function project(label, config, siteIds = config?.sites.map((s) => s.id) ?? []) {
  const dir = await tempDir(label);
  for (const id of siteIds) {
    await mkdir(path.join(dir, `content-${id}`), { recursive: true });
    await mkdir(path.join(dir, `code-${id}`), { recursive: true });
  }
  const file = path.join(dir, 'foliwake.config.json');
  const bytes = config ? json2(config) : null;
  if (bytes) await writeFile(file, bytes);
  return { dir, file, bytes };
}

async function cli(file, ...args) {
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI, ...args, '--config', file], { cwd: os.tmpdir(), env: CLI_ENV });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

async function cliJson(file, ...args) {
  const result = await cli(file, ...args, '--json');
  assert.equal(result.code, 0, `foliwake ${args.join(' ')}:\n${result.stdout}${result.stderr}`);
  return JSON.parse(result.stdout);
}

const git = async (cwd, ...args) => (await run('git', args, { cwd, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } })).stdout.trim();

async function gitRepo(dir, { remote } = {}) {
  await mkdir(dir, { recursive: true });
  await git(dir, 'init', '-q', '-b', 'main');
  for (const args of [['config', 'user.name', 'Acceptance'], ['config', 'user.email', 'acceptance@example.invalid'], ['config', 'commit.gpgsign', 'false']]) await git(dir, ...args);
  if (remote) await git(dir, 'remote', 'add', 'origin', remote);
}

/** Read-only picture of a Git checkout: refs, HEAD, status, worktrees, local config. */
async function gitState(dir) {
  return {
    head: await git(dir, 'rev-parse', 'HEAD').catch(() => null),
    refs: await git(dir, 'for-each-ref'),
    status: await git(dir, 'status', '--porcelain=v1', '--untracked-files=all'),
    worktrees: await git(dir, 'worktree', 'list', '--porcelain'),
    config: await git(dir, 'config', '--local', '--list'),
  };
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function httpGet(port, pathname, host) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: pathname, headers: { Host: host } }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      })
      .on('error', reject);
  });
}

// ---------------------------------------------------------------- S3 helpers (test side, local SeaweedFS only)

const s3 = () => new AwsClient({ accessKeyId: storeEnv.config.accessKeyId, secretAccessKey: storeEnv.config.secretAccessKey, service: 's3', region: storeEnv.config.region, retries: 0 });

/** Names of the `foliwake-test-p5d-*` buckets on the server (other agents' buckets are ignored). */
async function ourBuckets() {
  const res = await fetch(await s3().sign(`${ENDPOINT}/`, { method: 'GET' }));
  const xml = await res.text();
  assert.equal(res.status, 200, xml.slice(0, 200));
  return [...xml.matchAll(/<Name>([^<]*)<\/Name>/g)].map((m) => m[1]).filter((n) => n.startsWith(PREFIX)).sort();
}

async function createBucket(label) {
  const bucket = `${PREFIX}${label}-${randomBytes(4).toString('hex')}`;
  const res = await fetch(await s3().sign(`${ENDPOINT}/${bucket}`, { method: 'PUT' }));
  await res.arrayBuffer();
  assert.ok(res.status === 200, `create ${bucket}: ${res.status}`);
  cleanups.push(() => deleteTestBucket({ ...storeEnv.config, bucket }));
  return bucket;
}

/** Every key with its ETag and the bytes of refs/* and site.json; null when the bucket does not exist. */
async function snapshotBucket(bucket) {
  const objects = {};
  let continuation = null;
  for (let page = 0; page < 100; page += 1) {
    const url = new URL(`${ENDPOINT}/${bucket}`);
    url.searchParams.set('list-type', '2');
    if (continuation) url.searchParams.set('continuation-token', continuation);
    const res = await fetch(await s3().sign(url.toString(), { method: 'GET' }));
    const xml = await res.text();
    if (res.status === 404) return null;
    assert.equal(res.status, 200, xml.slice(0, 200));
    for (const [, block] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      objects[/<Key>([^<]*)<\/Key>/.exec(block)[1]] = /<ETag>([^<]*)<\/ETag>/.exec(block)?.[1] ?? '';
    }
    const next = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml);
    if (/<IsTruncated>true<\/IsTruncated>/.test(xml) && next) continuation = next[1];
    else break;
  }
  const pointers = {};
  for (const key of Object.keys(objects).filter((k) => k.startsWith('refs/') || k === 'site.json' || k.startsWith('branches/'))) {
    const res = await fetch(await s3().sign(`${ENDPOINT}/${bucket}/${key.split('/').map(encodeURIComponent).join('/')}`, { method: 'GET' }));
    pointers[key] = await res.text();
  }
  return { objects, pointers };
}

/**
 * A proxy in front of SeaweedFS (test-side only, no product change):
 * - `hold(req)`: hold matching requests until the client gives up;
 * - `ignoreConditions`: forward conditional PUTs WITHOUT If-None-Match/If-Match
 *   (re-signed with the test credentials) — a store that ignores conditions.
 */
async function storeProxy() {
  const state = { hold: () => false, ignoreConditions: false, held: 0, aborted: 0, after: [], recording: false };
  const server = http.createServer((req, res) => {
    if (state.recording) state.after.push(`${req.method} ${req.url}`);
    if (state.hold(req)) {
      state.held += 1;
      req.resume();
      res.on('close', () => (state.aborted += 1));
      return;
    }
    if (state.ignoreConditions && req.method === 'PUT' && (req.headers['if-none-match'] || req.headers['if-match'])) {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        try {
          const up = await s3().fetch(`${ENDPOINT}${req.url}`, { method: 'PUT', body: Buffer.concat(chunks), headers: req.headers['content-type'] ? { 'content-type': req.headers['content-type'] } : {} });
          const body = Buffer.from(await up.arrayBuffer());
          const headers = {};
          up.headers.forEach((value, name) => (headers[name] = value));
          res.writeHead(up.status, headers);
          res.end(body);
        } catch {
          res.destroy();
        }
      });
      return;
    }
    const upstream = http.request(`${ENDPOINT}${req.url}`, { method: req.method, headers: req.headers }, (up) => {
      res.writeHead(up.statusCode, up.headers);
      up.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () =>
    new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    });
  cleanups.push(close);
  return { state, endpoint: `http://127.0.0.1:${server.address().port}` };
}

// ---------------------------------------------------------------- browser helpers

/** The refusals that name a site whose storage is missing, by their address: the status core gives them. */
function refusalOfStorage(pathname) {
  if (pathname.startsWith('/api/rpc/media.') || pathname === '/api/rpc/sources.removePlan') return 503;
  return pathname === '/api/rpc/sources.list' ? 400 : null; // its keys are not set: SITE_CONFIG_INVALID
}

/** The site that a call of the browser names, refused with `text` for its storage; null for any other request. */
function storageSiteOf(address, text) {
  const url = new URL(address || 'about:blank');
  const status = refusalOfStorage(url.pathname);
  if (status === null || !text.includes(`status of ${status} `)) return null;
  return JSON.parse(url.searchParams.get('input') ?? '{}').site ?? null;
}

/**
 * `brokenStores`: sites whose storage is missing or refuses on purpose. Media answers them with a 503 it shows; Sources
 * asks for the plan of one source, to find a removal that was lost, and shows nothing when there is no storage.
 */
async function openPage({ viewport = { width: 1280, height: 900 }, context: shared, brokenStores = [] } = {}) {
  const context = shared ?? (await browser.newContext({ viewport }));
  const page = await context.newPage();
  const record = { test: currentTest, console: [], external: [], csp: [], bodies: [], html: [], storage: [], api: [], serverErrors: [] };
  observed.push(record);
  await page.addInitScript(() => {
    window.__csp = [];
    document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
  await context.route('**/*', (route) => {
    const url = route.request().url();
    if (allowedOrigins.has(new URL(url).origin)) return route.continue();
    record.external.push(url); // anything else — including the S3 endpoint — is an external request
    return route.abort();
  });
  page.on('console', (m) => {
    if (m.type() !== 'error' && m.type() !== 'warning') return;
    // Chrome logs every non-2xx response; these are the API refusals the flows under test provoke.
    if (/status of (401|403|404|409|422|501)/.test(m.text()) && m.location().url.includes('/api/')) return;
    // The History destination (new in the redesign) reads the bucket: an unreachable or refused store is a
    // 503 HISTORY_UNAVAILABLE that the screen shows as its error (sites under test with a failing store);
    // the named-versions list (`/history/names`, §D) reads the same bucket and answers the same way.
    if (/status of 503/.test(m.text()) && /\/api\/sites\/[^/]+\/history(\/names)?(\?|$)/.test(m.location().url)) return;
    if (brokenStores.includes(storageSiteOf(m.location().url, m.text()))) return;
    // The failing request's address is kept in the message, so an unexpected refusal names its endpoint.
    record.console.push(`${m.type()}: ${m.text()}${/status of \d+/.test(m.text()) ? ` (${new URL(m.location().url || 'about:blank').pathname})` : ''}`);
  });
  page.on('pageerror', (e) => record.console.push(`pageerror: ${e.message}`));
  page.on('request', (r) => {
    if (r.url().includes('/api/')) record.api.push(`${r.method()} ${new URL(r.url()).pathname}`);
  });
  page.on('response', async (r) => {
    if (!r.url().includes('/api/')) return;
    try {
      const body = await r.text();
      record.bodies.push(body);
      if (r.status() >= 500) record.serverErrors.push(`${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}: ${body}`);
    } catch {
      /* no body */
    }
  });
  /** CSP violations, page HTML and browser storage, for the final checks. */
  page.collect = async () => {
    if (page.isClosed()) return;
    record.csp.push(...(await page.evaluate(() => window.__csp ?? []).catch(() => [])));
    record.html.push(await page.content().catch(() => ''));
    record.storage.push(await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage })).catch(() => ''));
  };
  page.record = record;
  return { page, context };
}

/** The screen's h1 (Pages unless named; the workspace opens on Pages) and the selected site in the site switcher. */
async function waitForSite(page, id, heading = 'Pages') {
  await page.getByRole('heading', { level: 1, name: heading, exact: true }).waitFor();
  await page.getByTestId('site-name').filter({ hasText: new RegExp(`^${id}$`) }).waitFor();
}

/** Signs in: the workspace opens on the first site's Pages. */
async function signInPage(page, a, firstSite) {
  await signInBrowser(page, a);
  await waitForSite(page, firstSite);
  await go(page, `#/sites/${encodeURIComponent(firstSite)}/pages`);
  await waitForSite(page, firstSite);
}

/** The site switcher replaced <select id="site-picker">: its menu lists the sites (and "Add site"). */
async function siteMenuItems(page) {
  await page.getByTestId('site-switcher').click();
  const items = (await page.locator('#site-menu a[data-site]').allTextContents()).map((t) => t.trim());
  await page.keyboard.press('Escape');
  await page.locator('#site-menu').waitFor({ state: 'detached' });
  return items;
}
async function switchSite(page, id) {
  await page.getByTestId('site-switcher').click();
  await page.locator(`#site-menu a[data-site="${id}"]`).click();
  await page.getByTestId('site-name').filter({ hasText: new RegExp(`^${id}$`) }).waitFor();
}

const go = (page, hash) => page.evaluate((h) => (window.location.hash = h), hash);
// Preview & publish redesign: Recent activity and Technical details are disclosures (closed by default).
async function openDisclosure(page, testId) {
  const details = page.getByTestId(testId);
  await details.waitFor({ state: 'attached' });
  if (!(await details.evaluate((d) => d.open))) await details.locator('summary').first().click();
  await page.locator(`[data-testid="${testId}"][open]`).waitFor({ state: 'attached' });
}
/**
 * The read-only storage access check of a site: Sources › Plugins and troubleshooting › Check connections
 * (it moved there from the Storage tab, which now has "Check now"). Waits for the Storage access result that
 * matches `expected`, then for every check of the run to end (the button is named again), and answers it.
 */
async function checkStorageAccess(page, siteId, expected) {
  await go(page, `#/sites/${siteId}/sources`);
  await openDisclosure(page, 'sources-more');
  await page.getByRole('button', { name: 'Check connections' }).click();
  const checks = page.getByRole('region', { name: 'Other connection checks' });
  const result = checks.locator('div').filter({ has: page.getByRole('heading', { name: 'Storage access' }) });
  await result.filter({ hasText: expected }).waitFor();
  await page.locator('button:not([disabled])', { hasText: /^Check connections$/ }).waitFor({ timeout: 60000 });
  return result;
}
/** Settings › Storage › Check now on a bucket: it asks first; answers the warning, or the result once run. */
async function checkNow(page, { run = true } = {}) {
  await page.getByTestId('storage-check-now').click();
  const warning = page.getByTestId('storage-check-confirm');
  await warning.waitFor();
  if (!run) return warning;
  await warning.getByRole('button', { name: 'Write and delete test files' }).click();
  const result = page.locator('[data-testid="storage-check-result"][data-ok]');
  await result.waitFor({ timeout: 30000 });
  return result;
}
/** A source opens in a drawer (by its name, or on Edit settings from its ⋯); any other open drawer is closed first. */
async function openSource(page, id, via = 'name') {
  const drawer = page.locator(`[data-testid="source-drawer"][data-source="${id}"]`);
  if ((await drawer.count()) > 0) return drawer;
  if ((await page.getByTestId('source-drawer').count()) > 0) {
    await page.keyboard.press('Escape');
    await page.getByTestId('source-drawer').waitFor({ state: 'detached' });
  }
  const row = page.locator(`li[data-source="${id}"]`);
  if (via === 'configure') {
    await row.getByTestId('source-menu-button').click();
    await row.getByTestId('source-menu').getByRole('button', { name: 'Edit settings' }).click();
  } else await row.locator(`[data-open-source="${id}"]`).click();
  await drawer.waitFor();
  return drawer;
}
/** The source's closed Details ("Connection and troubleshooting"), inside its drawer's status view. */
async function openSourceDetails(page, id) {
  const drawer = await openSource(page, id);
  if ((await drawer.getAttribute('data-mode')) === 'settings') {
    await drawer.getByRole('button', { name: 'Back to status' }).click();
    await page.locator(`[data-testid="source-drawer"][data-source="${id}"][data-mode="source"]`).waitFor();
  }
  await openDisclosure(page, `details-${id}`);
  return drawer;
}
const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));
// Redesign: six destinations; Settings has the tabs addresses | token | storage | delivery | images.
const NAV = ['Pages', 'Media', 'Sources', 'Code', 'History', 'Settings'];
const SETTINGS_TABS = ['Addresses', 'Preview token', 'Storage', 'Delivery & cache', 'Images'];
const SCREENS = ['pages', 'media', 'sources', 'frontend', 'history', 'settings', 'settings/addresses', 'settings/token', 'settings/storage', 'settings/delivery', 'settings/images'];

// ============================================================================
// Store-independent suites: session, security, per-site problems, unavailable
// functions, configuration file safety.
// ============================================================================

describe('dashboard acceptance: sign-in, request security and layout', () => {
  let p;
  let a;

  before(async () => {
    p = await project('security', {
      version: 1,
      cache: { url: 'http://127.0.0.1:18090' },
      sites: [site('alpha'), { ...site('beta'), previewTokenEnv: 'P5D_ACC_PREVIEW_TOKEN', cache: { purgeTokenEnv: 'P5D_ACC_PURGE_TOKEN' } }],
    });
    a = await admin(p.file);
  });

  test('AC7 sign-in by account: signed out the dashboard sends to the e-mail sign-in; the session cookie is HttpOnly and not the link', async () => {
    const { page, context } = await openPage();
    await page.goto(`${a.origin}/`);
    await page.getByRole('heading', { name: 'Sign in to the admin' }).waitFor();
    await page.getByRole('link', { name: 'Sign in by e-mail' }).click();
    await page.getByText('Email me a sign-in link').waitFor();

    await signInPage(page, a, 'alpha');
    const cookie = (await context.cookies()).find((c) => c.name.endsWith('session_token'));
    assert.ok(cookie, 'session cookie set');
    assert.equal(cookie.httpOnly, true);
    assert.equal(await page.evaluate(() => document.cookie.includes('session_token')), false, 'not readable by page scripts');
    // The session survives a reload.
    await page.reload();
    await waitForSite(page, 'alpha');
    assert.deepEqual(await siteMenuItems(page), ['alpha', 'beta']);
    assert.doesNotMatch(a.stdout + a.stderr, /GET \/|POST \//, 'no request lines (and so no tokens) in the server output');
    await page.collect();
    await context.close();
  });

  test('AC7 refusals: forged Host → 421, no session → 401, missing CSRF / foreign Origin / cross-site sign-in → 403; a preview token never authorizes administration; nothing is written', async () => {
    const before = await readFile(p.file, 'utf8');
    // Forged Host (DNS rebinding) — before routing, for the API and the UI.
    for (const host of ['attacker.example', `rebind.example:${a.port}`, `127.0.0.1:${a.port + 1}`]) {
      assert.equal((await request(a, { path: '/', host })).status, 421, `UI with Host ${host}`);
      assert.equal((await request(a, { path: '/api/project', host })).status, 421, `API with Host ${host}`);
    }
    assert.equal((await request(a, { path: '/api/session', host: `localhost:${a.port}` })).status, 200, 'loopback name with the right port');
    // No session.
    assert.equal((await request(a, { path: '/api/project' })).status, 401);
    assert.equal((await request(a, { method: 'PUT', path: '/api/sites/alpha', headers: { Origin: a.origin }, body: { revision: sha(before), site: site('alpha') } })).status, 401);
    // Cross-site sign-in requests are refused by the sign-in page.
    assert.equal((await request(a, { method: 'POST', path: '/auth/sign-in?returnTo=%2F', headers: { Origin: 'http://attacker.example', 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'email=owner%40example.com' })).status, 403);
    // Signed in, but the mutation lacks CSRF or comes from another origin.
    const client = await apiSignIn(a);
    const { revision } = (await client.get('/api/project')).json;
    const edit = { revision, site: { ...site('alpha'), previewBaseHost: 'forged.alpha.localhost' } };
    assert.equal((await client.put('/api/sites/alpha', edit, { 'X-Foliwake-CSRF': '' })).status, 403, 'missing CSRF');
    assert.equal((await client.put('/api/sites/alpha', edit, { 'X-Foliwake-CSRF': 'wrong' })).status, 403, 'wrong CSRF');
    assert.equal((await client.put('/api/sites/alpha', edit, { Origin: 'http://attacker.example' })).status, 403, 'foreign Origin');
    assert.equal((await client.put('/api/sites/alpha', edit, { Origin: '', 'Sec-Fetch-Site': 'cross-site' })).status, 403, 'no Origin, cross-site fetch');
    assert.equal((await client.post('/api/sites/alpha/checks/storage-write', undefined, { Origin: 'http://attacker.example' })).status, 403, 'side-effecting diagnostic');
    // A preview token (or any other configured secret) is not an admin credential.
    const preview = SECRET_ENV.P5D_ACC_PREVIEW_TOKEN;
    assert.equal((await request(a, { method: 'POST', path: '/api/session', headers: { Origin: a.origin }, body: { token: preview } })).status, 401, 'preview token as login token');
    assert.equal((await request(a, { path: '/api/project', headers: { Authorization: `Bearer ${preview}` } })).status, 401, 'preview token as bearer');
    assert.equal((await request(a, { path: '/api/project', headers: { Cookie: `foliwake_admin=${preview}` } })).status, 401, 'preview token as session cookie');
    // No CORS: nothing allows a foreign page to read responses.
    const preflight = await request(a, { method: 'OPTIONS', path: '/api/project', headers: { Origin: 'http://attacker.example', 'Access-Control-Request-Method': 'GET' } });
    assert.ok(!Object.keys(preflight.headers).some((h) => h.startsWith('access-control-')), 'no CORS headers');
    assert.equal(await readFile(p.file, 'utf8'), before, 'no refused request changed the file');

    // In the browser: a page of another origin cannot use the admin session.
    const { page, context } = await openPage();
    await signInPage(page, a, 'alpha');
    assert.equal(await page.evaluate(async () => (await fetch('/api/sites/alpha/checks/repository', { method: 'POST' })).status), 403, 'same page without CSRF header');
    const foreign = await context.newPage();
    await context.unroute('**/*');
    await foreign.route('http://attacker.test/', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>x</title>' }));
    await foreign.goto('http://attacker.test/');
    const crossSite = await foreign.evaluate(async (origin) => {
      try {
        const res = await fetch(`${origin}/api/project`, { credentials: 'include' });
        return `readable ${res.status}`;
      } catch {
        return 'blocked';
      }
    }, a.origin);
    assert.equal(crossSite, 'blocked');
    await page.collect();
    await context.close();
  });

  test('AC4 (integration) a conforming community plugin registered through foliwake.plugins.json supplies its form and capabilities; the four states stay separate; a check is labelled with the configDigest and becomes stale after a change', async () => {
    const p = await project('plugins', null, ['alpha']);
    const registry = await installAdminPlugins(p.dir, { missing: true });
    await writeFixturePages(path.join(p.dir, 'upstream'), { revision: 'acc-r1', token: `${SENTINEL}-upstream`, items: [] });
    const sources = [
      { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content-alpha' } },
      { id: 'guides', plugin: 'fixture-pages', owns: ['/guides'], settings: { file: './upstream/pages.json' }, credentials: { token: 'P5D_ACC_UPSTREAM' } },
    ];
    const alpha = { ...site('alpha'), sources };
    await writeFile(p.file, json2({ version: 1, sites: [alpha] }));
    const a = await admin(p.file, { env: { FOLIWAKE_PLUGINS: registry, P5D_ACC_UPSTREAM: `${SENTINEL}-upstream` } });
    const client = await apiSignIn(a);
    assert.deepEqual((await client.get('/api/project')).json.features, { sourceIntegration: true });
    const plugins = (await client.get('/api/plugins')).json;
    const pages = plugins.plugins.find((x) => x.id === 'fixture-pages');
    assert.equal(pages.status, 'installed');
    assert.deepEqual(Object.keys(pages.configSchema.properties), ['file', 'pageSize']);
    assert.equal(pages.capabilities.readMode, 'immutable-revision');
    let guides = (await client.get('/api/sites/alpha')).json.sources.find((x) => x.id === 'guides');
    assert.deepEqual([guides.states.plugin, guides.states.check, guides.states.sync], ['installed', 'never', 'never'], 'configured ≠ checked ≠ synced');
    const digest = guides.states.config.revision;

    const { page, context } = await openPage({ brokenStores: ['alpha'] }); // its bucket was never made
    await signInPage(page, a, 'alpha');
    await go(page, '#/sites/alpha/sources');
    await page.locator('li[data-source="guides"]').waitFor();
    // Redesign: a source opens in a drawer; the four states and "Check connection" are under its closed Details.
    const card = await openSourceDetails(page, 'guides');
    let states = await page.getByTestId('states-guides').innerText();
    assert.match(states, /Never checked/);
    assert.match(states, /Never synced/);
    assert.doesNotMatch(states, /Passed|Snapshot /);
    await card.getByRole('button', { name: /Check connection/ }).click();
    await page.getByTestId('check-guides').filter({ hasText: 'Passed' }).waitFor();
    guides = (await client.get('/api/sites/alpha')).json.sources.find((x) => x.id === 'guides');
    assert.equal(guides.states.check.ok, true);
    assert.equal(guides.states.check.configRevision, digest, 'labelled with the configDigest it tested (Q7)');
    assert.equal(guides.states.sync, 'never', 'a passed check is not a sync');
    // The form comes from the descriptor: the plugin's own field titles, engine-owned controls (Edit settings, in the same drawer).
    await card.getByRole('button', { name: 'Edit settings' }).click();
    const schema = card.locator('[data-plugin="fixture-pages"]');
    assert.equal(await schema.getByLabel('Pages file').inputValue(), './upstream/pages.json');
    assert.equal(await schema.getByLabel('Items per listing batch').getAttribute('type'), 'number');
    assert.equal(await card.getByLabel('Access token').inputValue(), 'P5D_ACC_UPSTREAM');
    // Changing a setting → new digest → the earlier check is stale. Optional settings are folded under «More settings».
    await schema.getByTestId('optional-settings').locator('summary').click();
    await schema.getByLabel('Items per listing batch').fill('9');
    await card.getByRole('button', { name: 'Save source settings' }).click();
    await page.getByTestId('saved-notice').first().waitFor();
    await openSourceDetails(page, 'guides');
    await page.getByTestId('states-guides').filter({ hasText: 'Stale' }).waitFor();
    states = await page.getByTestId('states-guides').innerText();
    assert.match(states, /the settings changed since; check again/);
    assert.equal((await readJson(p.file)).sites[0].sources[1].settings.pageSize, 9);
    await page.collect();
    await context.close();
    await a.stop();
  });

  test('AC4 with an explicitly empty registry the shipped connectors are "Disabled by configuration", planned plugins are unavailable; Cloudflare is offered but not configured, Fastly/Akamai only named as planned; (Q5) Local Varnish is "configured, not verified"', async () => {
    // The standard connectors are available by default
    // (test/sources/shipped-connectors.test.js); AC4 uses an explicitly empty
    // registry, which replaces the default list. A
    // shipped connector it omits is "Disabled by configuration", not "Not
    // available yet"; genuinely planned providers stay "Not available yet".
    const empty = path.join(p.dir, 'empty.plugins.json');
    await writeFile(empty, json2({ version: 1, plugins: [] }));
    const a = await admin(p.file, { env: { FOLIWAKE_PLUGINS: empty } });
    const client = await apiSignIn(a);
    const cdn = (await client.get('/api/cdn-providers')).json;
    assert.equal(cdn.current, 'local-varnish');
    // Cloudflare is a real provider (not configured here); Fastly and Akamai are
    // only named as planned, never offered.
    const cloudflare = cdn.providers.find((x) => x.id === 'cloudflare');
    assert.equal(cloudflare.status, 'available');
    assert.equal(cloudflare.cloudflare.state, 'not-configured');
    for (const id of ['fastly', 'akamai']) {
      assert.equal(cdn.providers.find((x) => x.id === id), undefined, `${id} is not offered`);
      assert.ok(cdn.planned.some((x) => x.id === id), `${id} is listed as planned`);
    }
    const varnish = cdn.providers.find((x) => x.id === 'local-varnish');
    assert.equal(varnish.inspection.state, 'configured-not-verified');
    assert.ok(!('checkedAt' in varnish.inspection), 'no check time is invented');

    // Shipped connectors: disabled by configuration; planned plugins: not available yet. Both refused server-side (422 SOURCE_PLUGIN_UNAVAILABLE).
    const SHIPPED = ['drupal', 'git-markdown', 'google-docs', 'google-drive-markdown'];
    const PLANNED = ['aem', 'notion', 'wordpress'];
    const plugins = (await client.get('/api/plugins')).json;
    assert.deepEqual(plugins.plugins.map((x) => [x.id, x.status]), [['local-markdown', 'installed'], ...SHIPPED.map((id) => [id, 'disabled'])]);
    for (const id of SHIPPED) {
      const entry = plugins.plugins.find((x) => x.id === id);
      assert.equal(entry.origin, 'shipped', id);
      assert.match(entry.reason, new RegExp(`not selected in .*empty\\.plugins\\.json\\. To enable it, add \\{"shipped": "${id}"\\}`), id);
      assert.equal(entry.configSchema, undefined, `${id} has no form`);
      assert.ok(!plugins.planned.some((x) => x.id === id), `${id} is not planned`);
    }
    for (const id of PLANNED) assert.ok(plugins.planned.some((x) => x.id === id && x.status === 'planned' && x.reason), id);
    const revision = (await client.get('/api/project')).json.revision;
    for (const plugin of ['google-docs', 'notion']) {
      const created = await client.post('/api/sites', { revision, site: { ...site('zeta'), sources: [{ id: 'content', plugin, owns: ['/'] }] } });
      assert.equal(created.status, 422, plugin);
      assert.equal(created.json.error.code, 'SOURCE_PLUGIN_UNAVAILABLE', plugin);
    }
    const { page, context } = await openPage({ brokenStores: ['beta'] }); // its bucket was never made
    await signInPage(page, a, 'alpha');
    await go(page, '#/sites/beta/sources');
    await openDisclosure(page, 'sources-more'); // the plugin catalog is under "Plugins and troubleshooting"
    const catalog = page.getByTestId('plugin-catalog');
    await catalog.waitFor();
    for (const id of SHIPPED) {
      const text = await catalog.locator(`[data-plugin="${id}"]`).innerText();
      assert.match(text, /Disabled by configuration/, id);
      assert.match(text, new RegExp(`add \\{"shipped": "${id}"\\}`), id);
      assert.doesNotMatch(text, /Not available yet/, id);
    }
    for (const id of PLANNED) assert.match(await catalog.locator(`[data-plugin="${id}"]`).innerText(), /Not available yet/, id);
    for (const id of [...SHIPPED, ...PLANNED]) assert.equal(await catalog.locator(`[data-plugin="${id}"]`).getAttribute('aria-disabled'), 'true', id);
    assert.equal(await catalog.locator('input, button, select').count(), 0, 'nothing in the catalog can be selected');
    // The source picker of the one-step setup (Add site, Pages group): shipped connectors are disabled options with
    // that reason; planned ones too. The configuration file is not changed.
    const revisionBefore = (await client.get('/api/project')).json.revision;
    await page.getByTestId('site-switcher').click();
    await page.getByRole('button', { name: 'Add site' }).first().click();
    const setup = page.getByTestId('setup-page');
    await setup.getByLabel('Site name').fill('Zeta');
    await setup.getByLabel(/^Live hosts/).fill('zeta.localhost');
    await setup.getByLabel(/^Preview host/).fill('preview.zeta.localhost');
    await setup.getByRole('heading', { level: 2, name: 'Pages' }).waitFor();
    const picker = setup.getByTestId('plugin-picker');
    await picker.waitFor();
    for (const id of SHIPPED) assert.equal(await picker.locator(`input[value="${id}"]`).isDisabled(), true, `${id} cannot be selected`);
    for (const id of SHIPPED) assert.match(await picker.locator('label', { has: page.locator(`input[value="${id}"]`) }).innerText(), /Disabled by configuration \(shipped with the engine\)/, id);
    // Planned providers are not offered in the picker at all (the catalogue above lists them as "Not available yet").
    for (const id of PLANNED) assert.equal(await picker.locator(`input[value="${id}"]`).count(), 0, `${id} is not offered`);
    assert.equal(await picker.locator('input[value="local-markdown"]').isDisabled(), false);
    assert.equal((await client.get('/api/project')).json.revision, revisionBefore, 'the configuration file is unchanged');
    // Cloud CDNs: Cloudflare not configured (no Check), Fastly/Akamai planned only (the older hash lands on Settings › Delivery & cache).
    await go(page, '#/sites/beta/settings/delivery');
    await page.waitForFunction(() => window.location.hash === '#/sites/beta/settings/delivery');
    const list = page.getByTestId('cdn-providers');
    await list.waitFor();
    const cloudflareItem = list.locator('[data-provider="cloudflare"]');
    await cloudflareItem.getByTestId('cloudflare-not-configured').waitFor();
    assert.equal(await cloudflareItem.locator('button').count(), 0, 'cloudflare not configured: no Check button');
    for (const id of ['fastly', 'akamai']) {
      assert.equal(await list.locator(`[data-provider="${id}"]`).count(), 0, `${id} is not offered`);
    }
    assert.match(await page.getByTestId('cdn-planned').innerText(), /Planned providers: Fastly, Akamai/);
    assert.match(await page.getByTestId('cdn-current').innerText(), /Local Varnish — configured, not verified/);
    assert.match(await page.getByTestId('cdn-verification').innerText(), /Configured, not verified/);
    assert.doesNotMatch(await page.locator('main').innerText(), /Checked OK|Verified/);
    // The purge token is shown by variable name and status only.
    assert.match(await list.locator('[data-provider="local-varnish"]').innerText(), /P5D_ACC_PURGE_TOKEN\s*Variable set/);
    await page.collect();
    await context.close();
    await a.stop();
  });

  test('AC3 secrets are never displayed: credential fields show the variable name and set/missing only (HTML, API, browser storage, server output)', async () => {
    const { page, context } = await openPage({ brokenStores: ['beta'] }); // its bucket was never made
    await signInPage(page, a, 'alpha');
    await go(page, '#/sites/beta/settings/addresses');
    const previewToken = page.locator('[data-credential="previewTokenEnv"]');
    await previewToken.waitFor();
    assert.equal(await previewToken.getByRole('textbox').inputValue(), 'P5D_ACC_PREVIEW_TOKEN');
    assert.equal(await previewToken.locator('[data-credential-status]').getAttribute('data-credential-status'), 'set');
    for (const screen of SCREENS) {
      await go(page, `#/sites/beta/${screen}`);
      await page.waitForTimeout(150);
      await page.collect();
    }
    const haystacks = [...page.record.html, ...page.record.bodies, ...page.record.storage, a.stdout, a.stderr];
    for (const text of haystacks) assert.ok(!text.includes(SENTINEL), 'a credential value reached the browser or the log');
    await context.close();
  });

  test('AC8 keyboard and field-level errors: an invalid host is reported at the field, the typed values stay; Enter saves the corrected form', async () => {
    const before = await readFile(p.file, 'utf8');
    const { page, context } = await openPage();
    await signInPage(page, a, 'alpha');
    await go(page, '#/sites/alpha/settings/addresses');
    // A fresh load, so sequential focus navigation starts at the top of the document.
    await page.reload();
    const hosts = page.getByLabel('Live hosts');
    await hosts.waitFor();
    // Tab reaches, in this order, the skip link, the rail (Pages … Settings), the site switcher in the
    // topbar, the Settings tabs, the fields and the save button (order derived from the DOM).
    const stops = [];
    for (let i = 0; i < 80; i += 1) {
      await page.keyboard.press('Tab');
      const stop = await page.evaluate(() => {
        const el = document.activeElement;
        if (el?.getAttribute('data-testid') === 'site-switcher') return '[site-switcher]';
        return `${el?.tagName}:${(el?.getAttribute('name') ?? el?.textContent ?? '').trim().slice(0, 40)}`;
      });
      if (!stops.includes(stop)) stops.push(stop);
    }
    const expected = ['A:Skip to content', 'A:Pages', 'A:Sources', 'A:Code', 'A:History', 'A:Settings', '[site-switcher]', 'A:Addresses', 'A:Preview token', 'A:Storage', 'INPUT:liveHosts', 'INPUT:previewBaseHost', 'BUTTON:Save addresses'];
    for (const stop of expected) assert.ok(stops.includes(stop), `Tab reaches ${stop}: ${stops.join(' | ')}`);
    const order = expected.map((stop) => stops.indexOf(stop));
    assert.deepEqual([...order].sort((x, y) => x - y), order, `tab order: ${stops.join(' | ')}`);
    await hosts.focus();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('alpha.localhost, bad_host!');
    const previewHost = page.getByLabel('Preview base host');
    await previewHost.focus();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('kb.alpha.localhost');
    await page.keyboard.press('Enter');
    await page.locator('[data-slot="field-error"]').filter({ hasText: /not a valid hostname/ }).first().waitFor();
    assert.equal(await hosts.getAttribute('aria-invalid'), 'true');
    assert.equal(await hosts.inputValue(), 'alpha.localhost, bad_host!', 'typed value kept');
    assert.equal(await previewHost.inputValue(), 'kb.alpha.localhost', 'other edits kept');
    assert.equal(await readFile(p.file, 'utf8'), before, 'nothing written');
    await hosts.focus();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('alpha.localhost');
    await page.keyboard.press('Enter');
    await page.getByTestId('saved-notice').first().waitFor();
    assert.equal((await readJson(p.file)).sites[0].previewBaseHost, 'kb.alpha.localhost');
    await page.collect();
    await context.close();
  });

  test('AC8 mobile viewport (390 × 844): sign-in, site switching and every screen are usable without horizontal scrolling', async () => {
    const { page, context } = await openPage({ brokenStores: ['alpha', 'beta'], viewport: { width: 390, height: 844 } });
    await signInPage(page, a, 'alpha');
    const fits = async (label) => {
      await page.locator('main h1').first().waitFor();
      await page.waitForTimeout(80);
      const width = await page.evaluate(() => document.documentElement.scrollWidth);
      assert.ok(width <= 390, `${label}: page is ${width}px wide`);
    };
    for (const id of ['alpha', 'beta']) {
      // Site switching through the site switcher's menu (it replaced the <select>).
      await switchSite(page, id);
      await go(page, `#/sites/${id}/pages`);
      await waitForSite(page, id);
      await fits(`${id} / site menu closed`);
      // At phone width the rail is a menu sheet opened from the topbar.
      const nav = page.getByRole('navigation', { name: 'Site sections' });
      for (const name of NAV) {
        await page.getByTestId('menu-button').click();
        await nav.getByRole('link', { name, exact: true }).click();
        await page.getByRole('heading', { level: 1, name, exact: true }).waitFor();
        await fits(`${id} / ${name}`);
      }
      // Every Settings tab, reached through its tab link.
      // Settings opens on its first tab.
      const tabs = page.getByRole('navigation', { name: 'Settings' });
      for (const name of SETTINGS_TABS) {
        await tabs.getByRole('link', { name, exact: true }).click();
        await page.getByRole('navigation', { name: 'Settings' }).locator('a[aria-current="page"]').filter({ hasText: name }).waitFor();
        await fits(`${id} / Settings › ${name}`);
      }
    }
    await page.getByTestId('site-switcher').click();
    assert.ok(await page.getByRole('button', { name: 'Add site' }).isVisible());
    const menuWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(menuWidth <= 390, `open site menu: page is ${menuWidth}px wide`);
    await page.keyboard.press('Escape');
    await page.getByTestId('account-button').click();
    assert.ok(await page.locator('#account-menu').getByRole('button', { name: 'Sign out', exact: true }).isVisible());
    await page.collect();
    await context.close();
  });

  test('AC7 logout ends the session in the browser and on the server', async () => {
    const { page, context } = await openPage();
    await signInPage(page, a, 'alpha');
    await page.getByTestId('account-button').click();
    await page.locator('#account-menu').getByRole('button', { name: 'Sign out', exact: true }).click();
    await page.getByRole('heading', { name: 'Sign in to the admin' }).waitFor();
    assert.equal(await page.evaluate(async () => (await fetch('/api/project')).status), 401);
    await page.reload();
    await page.getByRole('heading', { name: 'Sign in to the admin' }).waitFor();
    const cookie = (await context.cookies()).find((c) => c.name === 'foliwake_admin');
    assert.ok(!cookie || cookie.value === '', 'cookie cleared');
    await page.collect();
    await context.close();
  });
});

describe('dashboard acceptance: per-site problems, bindings and configuration-file safety', () => {
  test('AC1/AC7 a site whose resolution fails shows its problem; an unreachable store fails only its own site; the healthy site stays usable', async () => {
    const closed = await freePort();
    const p = await project('problems', {
      version: 1,
      sites: [site('alpha'), { ...site('broken'), liveHosts: ['Not A Host'] }, site('offline', { endpoint: `http://127.0.0.1:${closed}` })],
    });
    await git(path.join(p.dir, 'code-alpha'), 'init', '-q', '-b', 'main');
    const a = await admin(p.file, { env: { FOLIWAKE_ADMIN_CHECK_TIMEOUT_MS: '3000' } });
    const client = await apiSignIn(a);
    const view = (await client.get('/api/project')).json;
    const byId = Object.fromEntries(view.sites.map((s) => [s.id, s]));
    assert.match(byId.broken.problem.message, /invalid live host/);
    assert.ok(byId.alpha.storageTarget && !byId.alpha.problem);
    const started = Date.now();
    const offline = await client.get('/api/sites/offline/status');
    assert.equal(offline.json.available, false);
    assert.ok(offline.json.reason);
    const access = (await client.post('/api/sites/offline/checks/storage-access')).json;
    assert.equal(access.ok, false);
    assert.equal(access.items.find((i) => i.name === 'Reachable').ok, false);
    assert.ok(Date.now() - started < 3000 * 2 + 2000, 'bounded');

    const { page, context } = await openPage({ brokenStores: ['alpha', 'offline'] }); // neither has a bucket
    await signInPage(page, a, 'alpha');
    assert.deepEqual(await siteMenuItems(page), ['alpha', 'broken (problem)', 'offline']);
    await switchSite(page, 'broken');
    await page.getByTestId('site-problem').waitFor();
    assert.match(await page.getByTestId('site-problem').innerText(), /invalid live host[\s\S]*Other sites can still be viewed and checked; saving any site needs this one fixed first/);
    await go(page, '#/sites/broken/sources');
    await openDisclosure(page, 'sources-more');
    assert.equal(await page.getByRole('button', { name: 'Check connections' }).isDisabled(), true, 'checks are unavailable for the broken site');
    await switchSite(page, 'offline');
    await page.waitForFunction(() => window.location.hash.startsWith('#/sites/offline/'));
    await go(page, '#/sites/offline/pages');
    await waitForSite(page, 'offline');
    // Pages states that the unreachable store could not be read (the old Overview's "Unavailable" live release).
    await page.getByTestId('preview-status').filter({ hasText: /The preview state is unavailable/ }).waitFor();
    // The healthy site still works: navigation, a diagnostic and its data.
    await switchSite(page, 'alpha');
    await page.waitForFunction(() => window.location.hash.startsWith('#/sites/alpha/'));
    await go(page, '#/sites/alpha/code');
    await openDisclosure(page, 'frontend-setup'); // the repository check is under "Repository and development setup"
    await page.getByRole('button', { name: 'Check repository' }).click();
    await page.getByTestId('check-repository').filter({ hasText: 'Passed' }).waitFor();
    await go(page, '#/sites/alpha/settings/addresses');
    assert.equal(await page.getByLabel('Preview base host').inputValue(), 'preview.alpha.localhost');
    // Whole-registry validation: while a sibling is invalid, a save of the healthy site is refused
    // visibly (the CLI would refuse the file too) and nothing is written …
    const before = await readFile(p.file, 'utf8');
    await page.getByLabel('Preview base host').fill('x.alpha.localhost');
    await page.getByRole('button', { name: 'Save addresses' }).click();
    await page.locator('[data-slot="error-summary"]').filter({ hasText: /broken[\s\S]*invalid live host/ }).waitFor();
    assert.equal(await page.getByLabel('Preview base host').inputValue(), 'x.alpha.localhost', 'the edit stays in the form');
    assert.equal(await readFile(p.file, 'utf8'), before);
    // … and the broken site itself can be corrected through the dashboard.
    await go(page, '#/sites/broken/settings/addresses');
    await page.getByLabel('Live hosts').fill('broken.localhost');
    await page.getByRole('button', { name: 'Save addresses' }).click();
    await page.getByTestId('saved-notice').first().waitFor();
    assert.deepEqual((await readJson(p.file)).sites[1].liveHosts, ['broken.localhost']);
    // The saved notice appears before the project (and its revision) is reloaded: wait for the
    // reloaded project — the switcher no longer marks "broken" as needing attention — instead of racing it.
    await page.getByTestId('site-switcher').filter({ hasText: 'broken.localhost' }).waitFor();
    assert.deepEqual(await siteMenuItems(page), ['alpha', 'broken', 'offline']);
    // The earlier repository result of alpha was tested at the previous revision: now marked stale.
    await go(page, '#/sites/alpha/code');
    await openDisclosure(page, 'frontend-setup');
    const stale = page.getByTestId('check-repository');
    await stale.filter({ hasText: 'Stale — configuration changed since this check' }).waitFor();
    assert.equal(await stale.getAttribute('data-stale'), 'true');
    await page.collect();
    await context.close();
    await a.stop();
  });

  test('AC2 bindings from a configuration outside the process cwd: Git worktree, local-only, mismatched remote and missing directory; the checks change no Git or content state', async () => {
    const dir = await tempDir('bindings');
    const frontend = path.join(dir, 'frontend');
    await gitRepo(frontend, { remote: 'git@github.com:example/shared-frontend.git' });
    await writeFile(path.join(frontend, 'site.css'), 'body{}\n');
    await git(frontend, 'add', '-A');
    await git(frontend, 'commit', '-q', '-m', 'Frontend');
    await git(frontend, 'worktree', 'add', '-q', '-b', 'feature/wt', path.join(dir, 'frontend-wt'));
    const local = path.join(dir, 'local-code');
    await gitRepo(local);
    await writeFile(path.join(local, 'x.css'), 'a{}\n');
    await git(local, 'add', '-A');
    await git(local, 'commit', '-q', '-m', 'Local');
    for (const id of ['wt', 'local', 'mismatch', 'missing']) {
      await mkdir(path.join(dir, `content-${id}`), { recursive: true });
      await writeFile(path.join(dir, `content-${id}`, 'help.md'), `# Help ${id}\n`);
    }
    const repository = 'https://github.com/example/shared-frontend';
    const file = path.join(dir, 'config', 'foliwake.config.json');
    await mkdir(path.dirname(file));
    const rel = (p) => path.relative(path.dirname(file), p);
    const config = {
      version: 1,
      sites: [
        { ...site('wt'), code: { root: rel(path.join(dir, 'frontend-wt')), repository }, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: rel(path.join(dir, 'content-wt')) } }] },
        { ...site('local'), code: { root: rel(local), repository: null }, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: rel(path.join(dir, 'content-local')) } }] },
        { ...site('mismatch'), code: { root: rel(frontend), repository: 'https://github.com/example/someone-else' }, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: rel(path.join(dir, 'content-mismatch')) } }] },
        { ...site('missing'), code: { root: rel(path.join(dir, 'no-such-folder')), repository }, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: rel(path.join(dir, 'content-missing')) } }] },
      ],
    };
    await writeFile(file, json2(config));
    assert.ok(path.relative(ROOT, file).startsWith('..'), 'the configuration is outside the admin process cwd (ROOT)');
    const gitBefore = { frontend: await gitState(frontend), wt: await gitState(path.join(dir, 'frontend-wt')), local: await gitState(local) };
    const contentBefore = await Promise.all(['wt', 'local', 'mismatch', 'missing'].map((id) => readFile(path.join(dir, `content-${id}`, 'help.md'), 'utf8')));

    const a = await admin(file);
    const client = await apiSignIn(a);
    assert.equal((await client.get('/api/project')).json.configFile, file);
    const wtView = (await client.get('/api/sites/wt')).json;
    assert.equal(wtView.resolved.codeRoot, path.join(dir, 'frontend-wt'), 'relative paths resolve against the configuration file');
    assert.equal(wtView.sources[0].settings.root, rel(path.join(dir, 'content-wt')));
    const results = {};
    for (const id of ['wt', 'local', 'mismatch', 'missing']) {
      const res = await client.post(`/api/sites/${id}/checks/repository`);
      assert.equal(res.status, 200, res.text);
      results[id] = res.json;
    }
    assert.equal(results.wt.ok, true, JSON.stringify(results.wt));
    assert.match(results.wt.items.find((i) => i.name === 'Remote identity').message, /origin matches github\.com\/example\/shared-frontend/);
    assert.equal(results.local.ok, true, JSON.stringify(results.local));
    assert.match(results.local.items.find((i) => i.name === 'Remote identity').message, /local-only/);
    assert.equal(results.mismatch.ok, false);
    assert.match(results.mismatch.items.find((i) => i.name === 'Remote identity').message, /CODE_REPOSITORY_MISMATCH/);
    assert.equal(results.missing.ok, false);
    assert.match(results.missing.items.find((i) => i.name === 'Folder').message, /does not exist/);
    for (const r of Object.values(results)) assert.equal(r.revision, sha(json2(config)), 'labelled with the configuration revision tested');

    // In the dashboard: the mismatch is shown on the Code screen.
    const { page, context } = await openPage();
    await signInPage(page, a, 'wt');
    await go(page, '#/sites/mismatch/code');
    await openDisclosure(page, 'frontend-setup');
    await page.getByRole('button', { name: 'Check repository' }).click();
    await page.getByTestId('check-repository').filter({ hasText: /Failed[\s\S]*CODE_REPOSITORY_MISMATCH/ }).waitFor();
    await page.collect();
    await context.close();

    assert.deepEqual({ frontend: await gitState(frontend), wt: await gitState(path.join(dir, 'frontend-wt')), local: await gitState(local) }, gitBefore, 'no Git state changed');
    assert.deepEqual(await Promise.all(['wt', 'local', 'mismatch', 'missing'].map((id) => readFile(path.join(dir, `content-${id}`, 'help.md'), 'utf8'))), contentBefore);
    assert.equal(await readFile(file, 'utf8'), json2(config), 'checks do not write the configuration');
    await a.stop();
  });

  test('AC6/AC5 (decision B narrowed) a file with `sources`: healthy sites save although another site names an unavailable plugin; that site shows its problem; operator settings are kept; a Git check is SOURCE_UNSUPPORTED (no Git transport in this build), never success', async () => {
    const dir = await tempDir('sources');
    for (const id of ['alpha', 'beta']) await mkdir(path.join(dir, `content-${id}`), { recursive: true });
    const registry = await installAdminPlugins(dir);
    const beta = { ...site('beta'), sources: [
      { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content-beta' }, operator: { allowPrivateHosts: ['cms.internal'] } },
      { id: 'wiki', plugin: 'not-installed-cms', owns: ['/wiki'], settings: { space: 'w' } },
      { id: 'repo', plugin: 'fixture-git', owns: ['/repo'], settings: { repository: 'https://git.example.com/beta.git' } },
    ] };
    const file = path.join(dir, 'foliwake.config.json');
    // Hand-formatted (4 spaces): the first dashboard save re-indents (documented), values and order stay.
    await writeFile(file, `${JSON.stringify({ version: 1, sites: [site('alpha'), beta] }, null, 4)}\n`);
    const a = await admin(file, { env: { FOLIWAKE_PLUGINS: registry } });
    const client = await apiSignIn(a);
    const view = (await client.get('/api/project')).json;
    assert.ok(view.sites.every((x) => !x.problem), 'no site is blocked');
    const betaView = (await client.get('/api/sites/beta')).json;
    assert.deepEqual(betaView.raw.sources, beta.sources, 'raw entry shown as written');
    assert.deepEqual(betaView.diagnostics.map((d) => [d.code, d.source]), [['SOURCE_PLUGIN_UNAVAILABLE', 'wiki']]);
    // Every healthy write works.
    const alpha = (await client.get('/api/sites/alpha')).json.raw;
    for (const [method, url, body] of [
      ['put', '/api/sites/alpha', { site: { ...alpha, previewBaseHost: 'x.alpha.localhost' } }],
      ['put', '/api/sites/beta', { site: { ...beta, liveHosts: ['b2.localhost'] } }],
      ['post', '/api/sites', { site: site('gamma') }],
      ['put', '/api/project/shared', { listeners: { livePort: 18080 } }],
    ]) {
      const res = await client[method](url, { revision: (await client.get('/api/project')).json.revision, ...body });
      assert.ok(res.status === 200 || res.status === 201, `${method} ${url}: ${res.text}`);
    }
    const written = await readJson(file);
    assert.deepEqual(written.sites[1].sources, beta.sources, '`sources` incl. operator settings and the unavailable plugin entry are unchanged');
    // Operator settings cannot be changed through ordinary source editing.
    const operatorEdit = structuredClone(written.sites[1]);
    operatorEdit.sources[0].operator.allowPrivateHosts.push('10.0.0.5');
    const refused = await client.put('/api/sites/beta', { revision: (await client.get('/api/project')).json.revision, site: operatorEdit });
    assert.equal(refused.status, 422);
    assert.equal(refused.json.error.code, 'SOURCE_OPERATOR_ONLY');
    // The UI: the site with the unavailable plugin shows it; the Git check is not a success.
    const { page, context } = await openPage({ brokenStores: ['beta'] }); // its bucket was never made
    await signInPage(page, a, 'alpha');
    await go(page, '#/sites/beta/sources');
    await page.getByTestId('site-diagnostics').filter({ hasText: 'SOURCE_PLUGIN_UNAVAILABLE' }).waitFor();
    // Operator settings and the per-source checks are under each source's troubleshooting disclosure.
    await openSourceDetails(page, 'content');
    assert.match(await page.getByTestId('operator-content').innerText(), /cms\.internal/);
    assert.equal(await page.getByTestId('operator-content').locator('input').count(), 0, 'operator settings are read-only');
    // Every platform: the Git transport is not in this build (merge preparation).
    await openSourceDetails(page, 'repo');
    await page.locator('[data-source="repo"]').getByRole('button', { name: /Check connection/ }).click();
    await page.getByTestId('check-repo').filter({ hasText: 'Not supported on this server' }).waitFor();
    assert.match(await page.getByTestId('check-repo').innerText(), /SOURCE_UNSUPPORTED/);
    assert.match(await page.getByTestId('check-repo').innerText(), /Git sources are not available in this build/);
    assert.doesNotMatch(await page.getByTestId('check-repo').innerText(), /Passed/);
    await page.collect();
    await context.close();
    await a.stop();
  });

  test('AC6 (decision D) a damaged configuration is never overwritten: invalid JSON and unknown keys are refused (422), a read-only directory fails without a partial file, crash leftovers do not matter', async () => {
    const p = await project('damaged', { version: 1, sites: [site('alpha')] });
    const a = await admin(p.file);
    const client = await apiSignIn(a);
    const view = (await client.get('/api/project')).json;
    const alpha = (await client.get('/api/sites/alpha')).json.raw;
    // A leftover temp file of a crashed save (partial JSON) is ignored: the real file is read and saves work.
    const leftover = path.join(p.dir, '.foliwake.config.json.99999.deadbeef.tmp');
    await writeFile(leftover, '{ "version": 1, "sites": [');
    assert.equal((await client.get('/api/project')).json.revision, view.revision);
    const saved = await client.put('/api/sites/alpha', { revision: view.revision, site: { ...alpha, previewBaseHost: 'saved.alpha.localhost' } });
    assert.equal(saved.status, 200, saved.text);
    const complete = await readFile(p.file, 'utf8');
    // Read-only directory: the write fails and the last complete file stays.
    await chmod(p.dir, 0o555);
    try {
      const res = await client.put('/api/sites/alpha', { revision: saved.json.revision, site: { ...alpha, previewBaseHost: 'ro.alpha.localhost' } });
      assert.equal(res.status, 500);
      assert.equal(res.json.error.code, 'CONFIG_WRITE_FAILED');
    } finally {
      await chmod(p.dir, 0o755);
    }
    assert.equal(await readFile(p.file, 'utf8'), complete);
    assert.deepEqual((await readdir(p.dir)).filter((n) => n.endsWith('.tmp') && !n.includes('99999')), [], 'no new temp file');
    // Unknown key (hand edit): the CLI loader refuses the file, so the dashboard never rewrites it.
    const unknown = complete.replace('"version": 1,', '"version": 1,\n  "x-owner-note": "keep me",');
    await writeFile(p.file, unknown);
    const u = (await client.get('/api/project')).json;
    assert.match(u.problems.join('\n'), /unknown top-level key "x-owner-note"/);
    const refusedUnknown = await client.put('/api/sites/alpha', { revision: u.revision, site: alpha });
    assert.equal(refusedUnknown.status, 422);
    assert.equal(await readFile(p.file, 'utf8'), unknown, 'unknown key kept byte for byte');
    // Invalid JSON: shown as a problem in the dashboard; saving is refused; bytes unchanged.
    const broken = '{ "version": 1, "sites": [ ';
    await writeFile(p.file, broken);
    const { page, context } = await openPage();
    await signInBrowser(page, a);
    await page.getByTestId('project-problems').waitFor();
    assert.match(await page.getByTestId('project-problems').innerText(), /invalid JSON/);
    const b = (await client.get('/api/project')).json;
    const res = await client.put('/api/sites/alpha', { revision: b.revision, site: alpha });
    assert.equal(res.status, 422);
    assert.equal(res.json.error.code, 'CONFIG_INVALID');
    assert.equal(await readFile(p.file, 'utf8'), broken, 'never replaced');
    await page.collect();
    await context.close();
    await a.stop();
  });

  test('AC5 add a site with --create on a non-existent file: the wizard writes the first site; CLI and dashboard reopen it', async () => {
    const dir = await tempDir('create');
    for (const sub of ['content-first', 'code-first']) await mkdir(path.join(dir, sub));
    const file = path.join(dir, 'new', 'foliwake.config.json');
    await mkdir(path.dirname(file));
    const a = await admin(file, { args: ['--create'] });
    const { page, context } = await openPage();
    await signInBrowser(page, a);
    // Redesign: no configuration banner in the main flow; the empty workspace says the file does not exist yet.
    await page.getByRole('heading', { level: 1, name: 'No sites yet' }).waitFor();
    assert.match(await page.getByTestId('empty-project').innerText(), /The configuration file does not exist yet\.[\s\S]*creates/);
    const bucket = `${PREFIX}first-${randomBytes(4).toString('hex')}`; // never created
    // The full-page setup ("Add website" writes the configuration; nothing is initialized or published).
    await setupSite(page, {
      name: 'First',
      liveHosts: 'first.localhost',
      previewHost: 'preview.first.localhost',
      content: '../content-first',
      code: '../code-first',
      endpoint: ENDPOINT,
      bucket,
      stateDir: '../state/first',
    });
    const written = await readJson(file);
    assert.deepEqual(written.sites.map((s) => s.id), ['first']);
    // With the integration the wizard writes a `sources` list (one Markdown folder owning the whole site).
    assert.deepEqual(written.sites[0].sources, [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: '../content-first' } }]);
    // Reopen: the CLI loads the new file; a restarted dashboard shows it.
    const list = await cliJson(file, 'site', 'list');
    assert.deepEqual(list.sites.map((s) => s.id), ['first']);
    await a.stop();
    const b = await admin(file);
    await signInBrowser(page, b);
    await waitForSite(page, 'first');
    if (!STORE_SKIP) assert.ok(!(await ourBuckets()).includes(bucket), 'saving did not create the bucket');
    await page.collect();
    await context.close();
    await b.stop();
  });
});

// ============================================================================
// Two sites on SeaweedFS (foliwake-test-p5d-* buckets): real bindings, status,
// diagnostics, saves, restarts, and the guarantee that saving never publishes.
// ============================================================================

describe('dashboard acceptance: two sites sharing /help and one frontend repository (SeaweedFS)', { skip: STORE_SKIP }, () => {
  const ids = ['a', 'b', 'c'];
  const buckets = {};
  let dir;
  let file;
  let a; // the admin process
  let serve;
  let ports;
  let snapshot; // buckets after the CLI setup, before any dashboard action
  let bucketsBefore;
  let liveA;
  let statusBefore;

  async function startServe() {
    const child = spawn(process.execPath, [CLI, 'serve', 'all', '--live-port', '0', '--preview-port', '0', '--config', file], { cwd: os.tmpdir(), env: CLI_ENV });
    const found = await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error(`serve did not start: ${out}`)), 20000);
      const onData = (chunk) => {
        out += chunk;
        const live = /^Live\s+a\s+http:\/\/a\.localhost:(\d+)\//m.exec(out);
        const preview = /^Preview\s+a\s+http:\/\/preview\.a\.localhost:(\d+)\//m.exec(out);
        if (live && preview) {
          clearTimeout(timer);
          resolve({ live: Number(live[1]), preview: Number(preview[1]) });
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('exit', (code) => reject(new Error(`serve exited ${code}: ${out}`)));
    });
    return { child, ports: found, stop: () => new Promise((resolve) => (child.exitCode !== null ? resolve() : (child.once('exit', resolve), child.kill('SIGTERM')))) };
  }

  before(async () => {
    dir = await tempDir('two-sites');
    // One frontend Git repository shared by every site.
    const frontend = path.join(dir, 'frontend');
    for (const part of ['components', 'scripts', 'styles']) await cp(path.join(ROOT, part), path.join(frontend, part), { recursive: true });
    await gitRepo(frontend, { remote: 'git@github.com:example/shared-frontend.git' });
    await git(frontend, 'add', '-A');
    await git(frontend, 'commit', '-q', '-m', 'Shared frontend');
    // Separate content folders, each with its own /help.
    for (const id of ids) {
      const content = path.join(dir, `content-${id}`);
      await cp(path.join(ROOT, 'content'), content, { recursive: true });
      await writeFile(path.join(content, 'help.md'), (await readFile(path.join(content, 'help.md'), 'utf8')).replace('We are here to help', `Site ${id.toUpperCase()} help`));
      buckets[id] = `${PREFIX}${id}-${randomBytes(4).toString('hex')}`;
      cleanups.push(() => deleteTestBucket({ ...storeEnv.config, bucket: buckets[id] }));
    }
    const shared = { root: './frontend', repository: 'https://github.com/example/shared-frontend' };
    file = path.join(dir, 'foliwake.config.json');
    await writeFile(
      file,
      json2({
        version: 1,
        sites: [
          site('a', { bucket: buckets.a, code: shared }),
          { ...site('b', { bucket: buckets.b, code: shared }), previewTokenEnv: 'P5D_ACC_PREVIEW_TOKEN' },
          site('c', { bucket: buckets.c, code: shared }), // never initialized: its bucket must never appear
        ],
      }),
    );
    // CLI setup (not the dashboard): initialize a and b, publish /help of a.
    for (const id of ['a', 'b']) assert.equal((await cliJson(file, 'code', 'prepare', '--site', id)).result.state, 'done');
    assert.equal((await cliJson(file, 'publish', 'help', 'home', '--site', 'a', '--wait')).state, 'done');
    serve = await startServe();
    ports = serve.ports;
    liveA = await httpGet(ports.live, '/help', 'a.localhost');
    assert.match(liveA.body, /Site A help/);
    snapshot = { a: await snapshotBucket(buckets.a), b: await snapshotBucket(buckets.b) };
    assert.ok(snapshot.a.pointers['refs/live.json'], 'site a has a live pointer');
    bucketsBefore = await ourBuckets();
    assert.ok(!bucketsBefore.includes(buckets.c));
    statusBefore = await cliJson(file, 'site', 'status', '--site', 'a');
    a = await admin(file);
  });

  after(async () => {
    await serve?.stop();
  });

  test('AC1 every screen, status read and diagnostic refers to the selected site; unknown site IDs never fall back', async () => {
    const client = await apiSignIn(a);
    const view = (await client.get('/api/project')).json;
    assert.deepEqual(view.sites.map((s) => [s.id, s.storageTarget]), ids.map((id) => [id, `${ENDPOINT}/${buckets[id]}`]));
    const status = { a: (await client.get('/api/sites/a/status')).json, b: (await client.get('/api/sites/b/status')).json };
    assert.equal(status.a.available, true);
    assert.ok(status.a.live?.release, JSON.stringify(status.a));
    assert.notEqual(status.b.live?.release, status.a.live.release, 'b has its own live pointer');
    for (const id of ['a', 'b']) {
      const access = (await client.post(`/api/sites/${id}/checks/storage-access`)).json;
      assert.equal(access.target, `${ENDPOINT}/${buckets[id]}`);
      assert.equal(access.ok, true, JSON.stringify(access));
      assert.match(access.items.find((i) => i.name === 'Binding').message, new RegExp(`name "${id}"`));
      const repo = (await client.post(`/api/sites/${id}/checks/repository`)).json;
      assert.equal(repo.ok, true, 'the shared frontend matches for both sites');
    }
    for (const [method, url] of [['get', '/api/sites/nope'], ['get', '/api/sites/nope/status'], ['post', '/api/sites/nope/checks/storage-access'], ['post', '/api/sites/nope/checks/repository']]) {
      const res = await client[method](url);
      assert.equal(res.status, 404, url);
      assert.equal(res.json.error.code, 'SITE_UNKNOWN');
    }

    const { page, context } = await openPage();
    await signInPage(page, a, 'a');
    // Redesign: the live release ID is under Pages › Technical details (closed by default).
    await openDisclosure(page, 'technical-details');
    await page.getByTestId('live-release-id').filter({ hasText: status.a.live.release }).waitFor();
    await switchSite(page, 'b');
    await waitForSite(page, 'b');
    await openDisclosure(page, 'technical-details');
    if (status.b.live?.release) await page.getByTestId('live-release-id').filter({ hasText: status.b.live.release }).waitFor();
    else await page.getByTestId('live-panel').filter({ hasText: 'No live release yet' }).waitFor();
    assert.doesNotMatch(await page.getByTestId('live-panel').innerText(), new RegExp(status.a.live.release));
    await go(page, '#/sites/b/settings/storage');
    // The summary names site b's own bucket (bound, so no longer an input).
    await page.getByTestId('storage-summary').filter({ hasText: buckets.b }).waitFor();
    assert.doesNotMatch(await page.getByTestId('storage-summary').innerText(), new RegExp(buckets.a));
    // Check now on b asks first, naming b's bucket and never a's (the write probe itself is the next describe's).
    const warning = await checkNow(page, { run: false });
    await warning.filter({ hasText: buckets.b }).waitFor();
    assert.doesNotMatch(await warning.innerText(), new RegExp(buckets.a));
    await warning.getByRole('button', { name: 'Cancel' }).click();
    // The read-only access check of site b reports b's bucket.
    await checkStorageAccess(page, 'b', buckets.b);
    await go(page, '#/sites/b/settings/addresses');
    assert.equal(await page.getByLabel('Preview base host').inputValue(), 'preview.b.localhost');
    await go(page, '#/sites/b/sources');
    const card = await openSource(page, 'content', 'configure');
    assert.equal(await card.getByRole('textbox', { name: 'Content folder' }).inputValue(), './content-b');
    // Unknown site: an explicit "not available", never site a's data.
    await go(page, '#/sites/nope/overview');
    await page.getByRole('heading', { name: 'Site not available' }).waitFor();
    assert.doesNotMatch(await page.locator('main').innerText(), new RegExp(`${buckets.a}|${buckets.b}|${status.a.live.release}`));
    await page.collect();
    await context.close();
  });

  test('AC1 (Q9) the default branch only, labelled “Default branch” on Code (Pages shows no branch) — never a full branch list', async () => {
    const client = await apiSignIn(a);
    const status = (await client.get('/api/sites/a/status')).json;
    assert.equal(status.branchScope, 'default-only');
    assert.deepEqual(status.branches.map((b) => b.branch), ['main']);
    const { page, context } = await openPage();
    await signInPage(page, a, 'a');
    // Redesign: the default branch is shown only on Code, in the section labelled “Default branch”.
    await go(page, '#/sites/a/code');
    await waitForSite(page, 'a', 'Code');
    // Since the Frontend redesign (2026-11-11): «Branch previews» lists the previews the engine knows
    // (core branches.list); this site has none, so nothing is listed and no CLI is suggested.
    await openDisclosure(page, 'frontend-setup'); // branch previews are under Developers
    await page.getByTestId('branch-heading').filter({ hasText: /^Branch previews$/ }).waitFor();
    const section = page.getByTestId('branch-previews');
    await section.getByTestId('branches-none').waitFor();
    assert.doesNotMatch(await section.innerText(), /foliwake branch list/);
    assert.equal(await page.locator('main select').count(), 0, 'no picker that implies a list');
    for (const screen of ['pages', 'frontend']) {
      await go(page, `#/sites/a/${screen}`);
      await page.waitForTimeout(150);
      assert.doesNotMatch(await page.locator('main').innerText(), /All branches|Все ветки|Existing branch previews/);
    }
    await page.collect();
    await context.close();
  });

  test('AC3 storage-access is read-only: bucket listings identical before and after, no bucket created (also for a site whose bucket does not exist)', async () => {
    const { page, context } = await openPage({ brokenStores: ['c'] }); // its bucket was never made
    await signInPage(page, a, 'a');
    await checkStorageAccess(page, 'a', 'Passed');
    await checkStorageAccess(page, 'c', /Failed[\s\S]*does not exist/);
    await go(page, '#/sites/c/pages'); // the never-initialized site says so (no storage yet, `foliwake init` creates it)
    await waitForSite(page, 'c');
    await page.getByTestId('site-binding').filter({ hasText: /Not initialized[\s\S]*no publication storage yet[\s\S]*foliwake code prepare --site c/ }).waitFor();
    await page.collect();
    await context.close();
    assert.deepEqual(await snapshotBucket(buckets.a), snapshot.a, 'bucket a unchanged');
    assert.equal(await snapshotBucket(buckets.c), null, 'bucket c still absent');
    assert.deepEqual(await ourBuckets(), bucketsBefore, 'no bucket created');
  });

  test('AC3 storage-write probe: warns first, writes and deletes only under _probe/, reports cleanup; refs, releases and content untouched', async () => {
    const { page, context } = await openPage();
    await signInPage(page, a, 'a');
    await go(page, '#/sites/a/settings/storage');
    const warning = await checkNow(page, { run: false });
    assert.match(await warning.innerText(), /temporary files under _probe\/ in [\s\S]*deletes exactly those files/);
    await warning.getByRole('button', { name: 'Cancel' }).click();
    assert.ok(!page.record.api.includes('POST /api/rpc/sites.checkStorage'), 'cancel sends nothing');
    // Check now: written, read back and deleted under _probe/ only; a complete cleanup leaves no file named.
    const result = await checkNow(page);
    assert.equal(await result.getAttribute('data-ok'), 'true');
    assert.match(await result.innerText(), /can be read and written, and the test files are gone/);
    await page.collect();
    await context.close();
    assert.deepEqual(await snapshotBucket(buckets.a), snapshot.a, 'listing, ETags and pointers identical: probe objects removed, nothing else touched');
    assert.deepEqual(await ourBuckets(), bucketsBefore);
  });

  test('AC5/AC8 edit allowed fields in the browser → save → only those fields change; key order and the other entries are kept byte for byte; the CLI reads the result', async () => {
    const beforeBytes = await readFile(file, 'utf8');
    const before = JSON.parse(beforeBytes);
    const { page, context } = await openPage();
    await signInPage(page, a, 'a');
    await go(page, '#/sites/b/settings/addresses');
    await page.getByLabel('Preview base host').fill('review.b.localhost');
    await page.getByRole('button', { name: 'Save addresses' }).click();
    const notice = page.getByTestId('saved-notice').first();
    await notice.waitFor();
    assert.match(await notice.innerText(), /^Saved\./);
    assert.match(await page.getByTestId('restart-requirements').innerText(), /Restart serve/);
    await go(page, '#/sites/b/settings/storage');
    await page.getByLabel('Signing region').fill('eu-west-1');
    await page.getByRole('button', { name: 'Save storage' }).click();
    await page.getByTestId('saved-notice').filter({ hasText: 'Saved.' }).waitFor();
    await page.collect();
    await context.close();

    const bytes = await readFile(file, 'utf8');
    const after = JSON.parse(bytes);
    assert.equal(bytes, json2(after), '2-space JSON with a final newline');
    assert.deepEqual(Object.keys(after), Object.keys(before));
    assert.equal(JSON.stringify(after.sites[0]), JSON.stringify(before.sites[0]), 'site a: content and key order identical');
    assert.equal(JSON.stringify(after.sites[2]), JSON.stringify(before.sites[2]), 'site c: content and key order identical');
    for (const id of ['a', 'c']) {
      const block = (bytesOf) => bytesOf.split('\n').filter((line) => line.includes(buckets[id]) || line.includes(`"${id}.localhost"`) || line.includes(`content-${id}`));
      assert.deepEqual(block(bytes), block(beforeBytes), `site ${id} lines byte-identical`);
    }
    const b = after.sites[1];
    assert.deepEqual(Object.keys(b), Object.keys(before.sites[1]), 'site b key order kept');
    assert.equal(b.previewBaseHost, 'review.b.localhost');
    assert.equal(b.storage.region, 'eu-west-1');
    assert.deepEqual({ ...b, previewBaseHost: before.sites[1].previewBaseHost, storage: { ...b.storage, region: undefined } }, { ...before.sites[1], storage: { ...before.sites[1].storage, region: undefined } }, 'nothing else changed');
    const list = await cliJson(file, 'site', 'list');
    assert.deepEqual(list.sites.map((s) => s.id), ids, 'the CLI loads the saved file');
  });

  test('AC5 bound fields (id, endpoint, bucket, state folder) are not editable in the UI and refused server-side with 422 FIELD_BOUND', async () => {
    const before = await readFile(file, 'utf8');
    const { page, context } = await openPage();
    await signInPage(page, a, 'a');
    await go(page, '#/sites/a/settings/storage');
    await page.getByLabel('Signing region').waitFor();
    for (const label of ['storage.endpoint', 'storage.bucket', 'stateDir']) {
      assert.equal(await page.locator(`input[name="${label}"]`).count(), 0, `${label} is not an input once bound`);
    }
    assert.equal(await page.getByLabel('Signing region').getAttribute('readonly'), null, 'region stays editable');
    // The bound values are shown, read-only, under the summary's Details.
    const details = page.getByTestId('storage-details');
    await details.locator('summary').click();
    assert.match(await details.innerText(), /Endpoint[\s\S]*Bucket[\s\S]*State folder/);
    // Bypassing the disabled inputs from the signed-in page itself.
    const statuses = await page.evaluate(async () => {
      const s = await (await fetch('/api/session')).json();
      const { revision } = await (await fetch('/api/project')).json();
      const raw = (await (await fetch('/api/sites/a')).json()).raw;
      const attempts = {
        id: { ...raw, id: 'a2' },
        'storage.endpoint': { ...raw, storage: { ...raw.storage, endpoint: 'http://127.0.0.1:9' } },
        'storage.bucket': { ...raw, storage: { ...raw.storage, bucket: 'foliwake-test-p5d-other' } },
        stateDir: { ...raw, stateDir: './elsewhere' },
      };
      const out = {};
      for (const [field, siteEntry] of Object.entries(attempts)) {
        const r = await fetch('/api/sites/a', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Foliwake-CSRF': s.csrf }, body: JSON.stringify({ revision, site: siteEntry }) });
        const body = await r.json();
        out[field] = [r.status, body.error.code, Object.keys(body.error.fields ?? {})];
      }
      return out;
    });
    for (const field of ['id', 'storage.endpoint', 'storage.bucket', 'stateDir']) assert.deepEqual(statuses[field], [422, 'FIELD_BOUND', [field]], field);
    // Duplicate assignments across sites fail before anything is written.
    const client = await apiSignIn(a);
    const { revision } = (await client.get('/api/project')).json;
    const rawB = (await client.get('/api/sites/b')).json.raw;
    const dupHost = await client.put('/api/sites/b', { revision, site: { ...rawB, liveHosts: ['a.localhost'] } });
    assert.equal(dupHost.status, 422);
    assert.match(dupHost.json.error.fields.liveHosts, /a\.localhost is assigned to both/);
    const dupState = await client.post('/api/sites', { revision, site: { ...site('e', { bucket: `${PREFIX}e-never` }), stateDir: './state/a' } });
    assert.equal(dupState.status, 422, dupState.text);
    const dupPreview = await client.post('/api/sites', { revision, site: { ...site('e', { bucket: `${PREFIX}e-never` }), previewBaseHost: 'preview.a.localhost' } });
    assert.equal(dupPreview.status, 422, dupPreview.text);
    await page.collect();
    await context.close();
    assert.equal(await readFile(file, 'utf8'), before, 'file unchanged');
  });

  test('AC6 two tabs and an external editor: a stale save → 409 conflict banner, the edits stay, reload shows the file; the external bytes are untouched', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const one = (await openPage({ context })).page;
    await signInPage(one, a, 'a');
    const two = (await openPage({ context })).page;
    await two.goto(`${a.origin}/#/sites/b/settings/storage`);
    await go(one, '#/sites/b/settings/storage');
    await one.getByLabel('Signing region').waitFor();
    await two.getByLabel('Signing region').waitFor();
    // Tab two saves first.
    await two.getByLabel('Signing region').fill('us-east-2');
    await two.getByRole('button', { name: 'Save storage' }).click();
    await two.getByTestId('saved-notice').waitFor();
    // Tab one still holds the old revision.
    await one.getByLabel('Signing region').fill('us-west-2');
    await one.getByRole('button', { name: 'Save storage' }).click();
    await one.getByTestId('conflict').waitFor();
    assert.match(await one.getByTestId('conflict').innerText(), /changed after you loaded it[\s\S]*Nothing was saved/);
    assert.equal(await one.getByLabel('Signing region').inputValue(), 'us-west-2', 'edit kept');
    assert.equal((await readJson(file)).sites[1].storage.region, 'us-east-2', 'tab two’s save stands');
    await one.getByRole('button', { name: 'Reload configuration' }).click();
    await one.getByTestId('conflict').waitFor({ state: 'detached' });
    assert.equal(await one.getByLabel('Signing region').inputValue(), 'us-east-2');
    // External editor (different formatting) between load and save.
    await one.getByLabel('Signing region').fill('ap-south-1');
    const external = await readJson(file);
    external.sites[1].storage.region = 'eu-central-1';
    const externalBytes = `${JSON.stringify(external, null, 4)}\n`;
    await writeFile(file, externalBytes);
    await one.getByRole('button', { name: 'Save storage' }).click();
    await one.getByTestId('conflict').waitFor();
    assert.equal(await one.getByLabel('Signing region').inputValue(), 'ap-south-1');
    assert.equal(await readFile(file, 'utf8'), externalBytes, 'external edit untouched');
    await one.getByRole('button', { name: 'Reload configuration' }).click();
    await one.getByTestId('conflict').waitFor({ state: 'detached' });
    assert.equal(await one.getByLabel('Signing region').inputValue(), 'eu-central-1');
    await one.collect();
    await two.collect();
    await context.close();
  });

  test('AC6 concurrent saves from two admin processes on one file: exactly one wins every round, the file is the winner’s', async () => {
    const second = await admin(file);
    const c1 = await apiSignIn(a);
    const c2 = await apiSignIn(second);
    for (let round = 0; round < 5; round += 1) {
      const { revision } = (await c1.get('/api/project')).json;
      const raw = (await c1.get('/api/sites/c')).json.raw;
      const [r1, r2] = await Promise.all([
        c1.put('/api/sites/c', { revision, site: { ...raw, previewBaseHost: `one${round}.c.localhost` } }),
        c2.put('/api/sites/c', { revision, site: { ...raw, previewBaseHost: `two${round}.c.localhost` } }),
      ]);
      assert.deepEqual([r1.status, r2.status].sort(), [200, 409], `round ${round}: ${r1.status}/${r2.status}`);
      const winner = r1.status === 200 ? r1 : r2;
      const bytes = await readFile(file);
      assert.equal(winner.json.revision, sha(bytes));
      assert.equal(JSON.parse(bytes).sites[2].previewBaseHost, `${r1.status === 200 ? 'one' : 'two'}${round}.c.localhost`);
    }
    await second.stop();
    assert.deepEqual((await readdir(dir)).filter((n) => n.endsWith('.tmp') || n.includes('.admin-lock')), [], 'no temp or lock file left');
  });

  test('AC8 save → restart `serve` with the printed command → the new live host is effective; before the restart it is not (no hot reload claimed)', async () => {
    const { page, context } = await openPage();
    await signInPage(page, a, 'a');
    await go(page, '#/sites/a/settings/addresses');
    await page.getByLabel('Live hosts').fill('a.localhost, a2.localhost');
    await page.getByRole('button', { name: 'Save addresses' }).click();
    const requirements = page.getByTestId('restart-requirements');
    await requirements.waitFor();
    const text = await requirements.innerText();
    assert.match(text, /Restart serve/);
    assert.ok(text.includes(`pnpm foliwake serve all --config ${file}`), text);
    assert.match(text, /Re-run cache:up/);
    assert.equal((await httpGet(ports.live, '/help', 'a2.localhost')).status, 404, 'not active before the restart');
    // The documented step (run here with node instead of pnpm).
    await serve.stop();
    serve = await startServe();
    ports = serve.ports;
    const fresh = await httpGet(ports.live, '/help', 'a2.localhost');
    assert.equal(fresh.status, 200);
    assert.match(fresh.body, /Site A help/);
    assert.equal((await httpGet(ports.live, '/help', 'a.localhost')).body, liveA.body, 'the old host serves the same page');
    await page.collect();
    await context.close();
  });

  test('AC5/AC8 restart persistence: after restarting `foliwake admin` the saved values are shown; a used sign-in link does not work twice', async () => {
    const { page, context } = await openPage();
    await signInPage(page, a, 'a');
    await page.goto('about:blank');
    await a.stop();
    a = await admin(file);
    // The account session is the server's, not the process's: it outlives the restart.
    await page.goto(`${a.origin}/`);
    await waitForSite(page, 'a');
    const link = new URL(await a.signInLink());
    assert.equal((await request(a, { path: link.pathname + link.search, headers: { 'X-Forwarded-For': '10.200.0.1' } })).status, 302);
    const again = await request(a, { path: link.pathname + link.search, headers: { 'X-Forwarded-For': '10.200.0.2' } });
    assert.ok(![].concat(again.headers['set-cookie'] ?? []).some((c) => /session_token=[^;]+/.test(c) && !/session_token=;/.test(c)), 'no second session from one link');
    await signInPage(page, a, 'a');
    await go(page, '#/sites/a/settings/addresses');
    await page.getByLabel('Live hosts').waitFor();
    assert.equal(await page.getByLabel('Live hosts').inputValue(), 'a.localhost, a2.localhost');
    await go(page, '#/sites/b/settings/addresses');
    await page.getByRole('heading', { level: 1 }).first().waitFor();
    await page.waitForTimeout(150);
    assert.equal(await page.getByLabel('Preview base host').inputValue(), 'review.b.localhost');
    await page.collect();
    await context.close();
  });

  test('AC5 (decision C) saving never initializes, creates a bucket, promotes, previews or publishes: after every save above and a new site, buckets and pointers are unchanged', async () => {
    const { page, context } = await openPage();
    await signInPage(page, a, 'a');
    const bucketD = `${PREFIX}d-${randomBytes(4).toString('hex')}`;
    cleanups.push(() => deleteTestBucket({ ...storeEnv.config, bucket: bucketD }));
    // The full-page setup; a duplicate bucket is refused by the whole-registry validation before anything is written.
    await setupSite(page, {
      name: 'D',
      liveHosts: 'd.localhost',
      previewHost: 'preview.d.localhost',
      content: './content-c',
      repository: 'https://github.com/example/shared-frontend',
      code: './frontend',
      endpoint: ENDPOINT,
      duplicateBucket: { bucket: buckets.a, message: /same storage target/ },
      bucket: bucketD,
      stateDir: './state/d',
    });
    await page.collect();
    await context.close();

    assert.deepEqual((await readJson(file)).sites.map((s) => s.id), ['a', 'b', 'c', 'd']);
    assert.deepEqual(await snapshotBucket(buckets.a), snapshot.a, 'site a: every object, refs/live.json, refs/preview.json and site.json unchanged');
    assert.deepEqual(await snapshotBucket(buckets.b), snapshot.b, 'site b unchanged');
    assert.equal(await snapshotBucket(buckets.c), null);
    assert.equal(await snapshotBucket(bucketD), null, 'the new site’s bucket was not created');
    assert.deepEqual(await ourBuckets(), bucketsBefore, 'no bucket created by any save');
    assert.equal((await httpGet(ports.live, '/help', 'a.localhost')).body, liveA.body, 'live page unchanged');
    assert.deepEqual((await cliJson(file, 'site', 'status', '--site', 'a')).live, statusBefore.live, '`foliwake status` reports the same live release');
    assert.ok(!(await readdir(path.join(dir, 'state'))).includes('d'), 'no state directory initialized for d');
  });

  test('AC7 the live and preview listeners never serve the admin UI or API', async () => {
    const index = await request(a, { path: '/' });
    const asset = /src="(\/assets\/[^"]+\.js)"/.exec(index.text)?.[1];
    assert.ok(asset, 'admin index references its bundle');
    for (const [port, host] of [[ports.live, 'a.localhost'], [ports.live, 'b.localhost'], [ports.preview, 'preview.a.localhost'], [ports.live, '127.0.0.1']]) {
      for (const pathname of ['/api/session', '/api/project', '/api/sites/a', '/api/logout', asset]) {
        const res = await httpGet(port, pathname, host);
        assert.ok(!(res.status === 200 && /"authenticated"|"configFile"|"boundFields"/.test(res.body)), `${host}${pathname} answered like the admin API`);
        assert.ok(!res.body.includes('Sign in to the admin') && !(pathname === asset && res.status === 200), `${host}${pathname} served admin UI`);
      }
    }
  });
});

// ============================================================================
// Storage diagnostics edge cases (SeaweedFS + a test-side proxy).
// ============================================================================

describe('dashboard acceptance: storage diagnostics under failure (SeaweedFS + test proxy)', { skip: STORE_SKIP }, () => {
  let p;
  let a;
  let held;
  let lax;
  const b = {};
  const TIMEOUT = 4000;

  before(async () => {
    for (const id of ['denied', 'lax', 'slow']) b[id] = await createBucket(id);
    held = await storeProxy();
    lax = await storeProxy();
    lax.state.ignoreConditions = true;
    p = await project('diagnostics', {
      version: 1,
      sites: [
        { ...site('denied'), storage: { endpoint: ENDPOINT, bucket: b.denied, accessKeyEnv: 'P5D_ACC_BAD_ACCESS', secretKeyEnv: 'P5D_ACC_BAD_SECRET' } },
        { ...site('nocreds'), storage: { endpoint: ENDPOINT, bucket: `${PREFIX}nocreds-never`, accessKeyEnv: 'P5D_ACC_UNSET_ACCESS', secretKeyEnv: 'P5D_ACC_UNSET_SECRET' } },
        site('lax', { endpoint: lax.endpoint, bucket: b.lax }),
        site('slow', { endpoint: held.endpoint, bucket: b.slow }),
      ],
    });
    a = await admin(p.file, { env: { FOLIWAKE_ADMIN_CHECK_TIMEOUT_MS: String(TIMEOUT) } });
  });

  test('AC3 missing and invalid credential references, denied access: reported by variable name, nothing written, no value shown anywhere', async () => {
    const deniedBefore = await snapshotBucket(b.denied);
    const bucketsBefore = await ourBuckets();
    const { page, context } = await openPage({ brokenStores: ['denied', 'nocreds'] });
    await signInPage(page, a, 'denied');
    await go(page, '#/sites/nocreds/settings/storage');
    await page.locator('[data-credential="storage.accessKeyEnv"] [data-credential-status="missing"]').waitFor();
    await page.locator('[data-credential="storage.secretKeyEnv"] [data-credential-status="missing"]').waitFor();
    assert.equal(await page.getByLabel('Access key variable').inputValue(), 'P5D_ACC_UNSET_ACCESS');
    const missing = /Failed[\s\S]*P5D_ACC_UNSET_ACCESS, P5D_ACC_UNSET_SECRET not set/;
    await checkStorageAccess(page, 'nocreds', missing);
    await go(page, '#/sites/denied/settings/storage');
    await page.locator('[data-credential="storage.accessKeyEnv"] [data-credential-status="set"]').waitFor();
    await checkStorageAccess(page, 'denied', 'Failed');
    await go(page, '#/sites/denied/settings/storage');
    const probe = await checkNow(page);
    assert.equal(await probe.getAttribute('data-ok'), 'false', 'the write probe with refused keys fails');
    assert.match(await probe.innerText(), /The check found a problem/);
    for (const screen of SCREENS) {
      await go(page, `#/sites/denied/${screen}`);
      await page.waitForTimeout(120);
      await page.collect();
    }
    for (const text of [...page.record.html, ...page.record.bodies, ...page.record.storage, a.stdout, a.stderr]) assert.ok(!text.includes(SENTINEL), 'credential value exposed');
    await context.close();
    assert.deepEqual(await snapshotBucket(b.denied), deniedBefore, 'denied bucket unchanged');
    assert.deepEqual(await ourBuckets(), bucketsBefore, 'no bucket created');
  });

  test('AC3 a store that ignores conditional writes is reported as unsupported; only _probe/ objects were written and they are cleaned up', async () => {
    const { page, context } = await openPage();
    await signInPage(page, a, 'denied');
    await go(page, '#/sites/lax/settings/storage');
    const result = await checkNow(page);
    assert.equal(await result.getAttribute('data-ok'), 'false');
    const conditional = result.locator('[data-step="conditional"][data-ok="false"]');
    assert.match(await conditional.innerText(), /does not support the safe writes publishing needs/);
    assert.doesNotMatch(await result.innerText(), /Test files still there/, 'the cleanup was complete');
    await page.collect();
    await context.close();
    assert.deepEqual(Object.keys((await snapshotBucket(b.lax)).objects), [], 'nothing left in the bucket');
  });

  test('AC7 (decision E) a storage-write probe that hangs is stopped at the timeout; the response is bounded and reports the cleanup', async () => {
    held.state.hold = (req) => req.method === 'PUT' && req.url.includes('/concurrent-create');
    const client = await apiSignIn(a);
    const started = Date.now();
    const res = await client.post('/api/sites/slow/checks/storage-write');
    const took = Date.now() - started;
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.ok, false);
    assert.match(res.json.message, new RegExp(`did not finish within ${TIMEOUT} ms and was stopped`));
    assert.match(res.json.items.find((i) => i.name === 'Capabilities').message, /in-flight requests were aborted/);
    assert.equal(res.json.cleanup, 'complete', JSON.stringify(res.json));
    assert.ok(took < TIMEOUT + 5000 + 3000, `bounded: ${took} ms`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(held.state.aborted, held.state.held, 'every held request was aborted by the server');
    held.state.recording = true;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.deepEqual(held.state.after, [], 'the stopped probe sends nothing afterwards');
    held.state.recording = false;
    held.state.hold = () => false;
    assert.deepEqual(Object.keys((await snapshotBucket(b.slow)).objects), [], 'no probe object left');
    // The healthy diagnostics of the same server still work afterwards.
    const after = await client.post('/api/sites/slow/checks/storage-access');
    assert.equal(after.json.items.find((i) => i.name === 'Reachable').ok, true);
  });
});

// ============================================================================

// ============================================================================
// Check / Sync / Preview / Publish in
// the dashboard and `publish --expect` in the CLI, on one engine path.
// ============================================================================

describe('acceptance: sync, reviewed preview and publish with the expected version (dashboard + CLI, SeaweedFS)', { skip: STORE_SKIP }, () => {
  const TOKEN = `${SENTINEL}-docs`;
  let dir;
  let file;
  let bucket;
  let env;
  let docsPage;

  const docs = (revision, body, extra = {}) => writeFixturePages(path.join(dir, 'docs-upstream'), { revision, token: TOKEN, items: [{ nativeId: 'doc:a', path: '/docs/a', title: 'Doc A', body, ...extra }] });
  async function cliP(...args) {
    try {
      const { stdout, stderr } = await run(process.execPath, [CLI, ...args, '--config', file, '--site', 'p'], { cwd: os.tmpdir(), env });
      return { code: 0, stdout, stderr };
    } catch (error) {
      return { code: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
    }
  }
  const store = () => new AwsClient({ accessKeyId: storeEnv.config.accessKeyId, secretAccessKey: storeEnv.config.secretAccessKey, service: 's3', region: storeEnv.config.region, retries: 0 });
  async function object(key) {
    const response = await store().fetch(`${ENDPOINT}/${bucket}/${key}`);
    return response.ok ? Buffer.from(await response.arrayBuffer()) : null;
  }
  async function liveBody(pagePath) {
    const ref = JSON.parse(await object('refs/live.json'));
    const sr = JSON.parse(await object(`site-releases/${ref.site_release}.json`));
    const entry = JSON.parse(await object(`content-releases/${sr.content_release}.json`)).entries[pagePath];
    return entry ? (await object(`blobs/sha256/${entry.body.replace('sha256:', '')}`)).toString('utf8') : null;
  }

  before(async () => {
    dir = await tempDir('pin-pair');
    const frontend = path.join(dir, 'frontend');
    for (const part of ['components', 'scripts', 'styles']) await cp(path.join(ROOT, part), path.join(frontend, part), { recursive: true });
    await gitRepo(frontend);
    await git(frontend, 'add', '-A');
    await git(frontend, 'commit', '-q', '-m', 'frontend');
    await cp(path.join(ROOT, 'content'), path.join(dir, 'content-p'), { recursive: true });
    const registry = await installAdminPlugins(dir);
    await docs('r1', 'Docs v1.');
    bucket = `${PREFIX}pin-pair-${randomBytes(4).toString('hex')}`;
    cleanups.push(() => deleteTestBucket({ ...storeEnv.config, bucket }));
    file = path.join(dir, 'foliwake.config.json');
    const base = site('p', { bucket, code: { root: './frontend', repository: null } });
    await writeFile(file, json2({ version: 1, sites: [{ ...base, sources: [
      { id: 'content', plugin: 'local-markdown', owns: ['=/', '/help', '/questions'], settings: { root: './content-p' } },
      { id: 'docs', plugin: 'fixture-pages', owns: ['/docs'], settings: { file: './docs-upstream/pages.json' }, credentials: { token: 'FIXTURE_DOCS_TOKEN' } },
    ] }] }));
    env = { ...CLI_ENV, FOLIWAKE_PLUGINS: registry, FIXTURE_DOCS_TOKEN: TOKEN };
    assert.equal((await cliP('code', 'prepare')).code, 0);
  });

  test('CLI: `preview` prints the version, `status` shows it; `publish --expect` publishes only that version; a moved snapshot, a newer preview, an edited page, a malformed value, a missing --expect or a code change is refused', async () => {
    const before = await object('refs/live.json');
    const synced = await cliP('source', 'sync', '--json');
    assert.equal(synced.code, 0, synced.stdout + synced.stderr);
    docsPage = JSON.parse(synced.stdout).result.results.find((r) => r.source === 'docs').items[0].page_id;
    assert.deepEqual(await object('refs/live.json'), before, 'sync never changes live');
    assert.equal(await object('refs/preview.json'), null, 'sync never previews');

    const preview = await cliP('preview');
    assert.equal(preview.code, 0, preview.stdout + preview.stderr);
    const reviewed = /--expect (sr_[0-9a-f]{32})/.exec(preview.stdout)?.[1];
    assert.ok(reviewed, preview.stdout);
    assert.match(preview.stdout, /Built from: docs=ss_[0-9a-f]+ \(r1\)/);
    const status = await cliP('site', 'status');
    assert.match(status.stdout, new RegExp(`^Version    ${reviewed} · built from docs=ss_[0-9a-f]+ \\(r1\\) · code cd_[0-9a-f]+ \\(publish it with --expect ${reviewed}\\)$`, 'm'));
    assert.match(preview.stdout, /Rendered with code cd_[0-9a-f]+/);
    const statusJson = JSON.parse((await cliP('site', 'status', '--json')).stdout);
    assert.equal(statusJson.previewVersion.site_release, reviewed);
    assert.equal(statusJson.previewVersion.inputs.docs.revision, 'r1');

    // The snapshot moves after the review: refused, never substituted.
    await docs('r2', 'Docs v2.');
    assert.equal((await cliP('source', 'sync', '--source', 'docs')).code, 0);
    const liveBefore = await object('refs/live.json');
    const moved = await cliP('publish', docsPage, '--expect', reviewed, '--json');
    assert.equal(moved.code, 1);
    assert.equal(JSON.parse(moved.stdout).code, 'PUBLISH_PREVIEW_CHANGED');
    assert.match(JSON.parse(moved.stdout).message, /Source "docs" changed since the preview[\s\S]*Review the preview again/);
    const movedText = await cliP('publish', docsPage, '--expect', reviewed);
    assert.match(movedText.stderr, /Review the preview again: `foliwake preview/);
    assert.deepEqual(await object('refs/live.json'), liveBefore, 'refs/live.json unchanged');
    const malformed = await cliP('publish', docsPage, '--expect', 'latest');
    assert.notEqual(malformed.code, 0);
    assert.match(malformed.stdout + malformed.stderr, /--expect must be the reviewed preview release ID \(sr_<32 hex>\)/);

    // Review again; a newer preview made meanwhile makes the earlier version stale too.
    const second = /--expect (sr_[0-9a-f]{32})/.exec((await cliP('preview')).stdout)[1];
    const third = /--expect (sr_[0-9a-f]{32})/.exec((await cliP('preview', 'help')).stdout)[1];
    const replaced = JSON.parse((await cliP('publish', docsPage, '--expect', second, '--json')).stdout);
    assert.equal(replaced.code, 'PUBLISH_PREVIEW_CHANGED');
    assert.match(replaced.message, new RegExp(`you reviewed ${second}, the current preview is ${third}`));
    // An edited page after the review is not the reviewed version.
    const help = path.join(dir, 'content-p', 'help.md');
    const original = await readFile(help, 'utf8');
    await writeFile(help, original.replace('We are here to help', 'Edited after the review'));
    const edited = JSON.parse((await cliP('publish', 'help', '--expect', third, '--json')).stdout);
    assert.equal(edited.code, 'PUBLISH_PREVIEW_CHANGED');
    assert.match(edited.message, /Page "help" differs from the reviewed preview/);
    await writeFile(help, original);
    assert.deepEqual(await object('refs/live.json'), liveBefore);

    // The current version publishes exactly the selected pages: docs v2 (reviewed), never v3.
    await docs('r3', 'Docs v3, never synced.');
    const current = /--expect (sr_[0-9a-f]{32})/.exec((await cliP('preview')).stdout)[1];
    const ok = await cliP('publish', docsPage, '--expect', current, '--wait', '--json');
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    assert.equal(JSON.parse(ok.stdout).inputs.docs.revision, 'r2');
    assert.match(await liveBody('/docs/a'), /Docs v2\./);
    assert.equal(await liveBody('/help'), null, 'an unselected page is not published');
    // On a site with a snapshot source --expect is mandatory — a usage error that says how to get the version; nothing is published.
    const liveNow = await object('refs/live.json');
    const plain = await cliP('publish', 'home');
    assert.equal(plain.code, 2, plain.stdout + plain.stderr);
    assert.match(plain.stderr, /--expect <preview release> is required: this site has snapshot sources[\s\S]*`foliwake preview home`[\s\S]*`foliwake site status`/);
    assert.deepEqual(await object('refs/live.json'), liveNow, 'nothing published without --expect');

    // Live code changes between the review and the publication → refused (the same content with other code was not reviewed).
    const reviewedForCode = /--expect (sr_[0-9a-f]{32})/.exec((await cliP('preview', 'help')).stdout)[1];
    const frontend = path.join(dir, 'frontend');
    await writeFile(path.join(frontend, 'styles', 'styles.css'), `${await readFile(path.join(frontend, 'styles', 'styles.css'), 'utf8')}\n/* new layout */\n`);
    await git(frontend, 'commit', '-q', '-am', 'new layout');
    const prepared = JSON.parse((await cliP('code', 'prepare', '--json')).stdout).result;
    assert.equal(prepared.state, 'done', JSON.stringify(prepared));
    assert.equal((await cliP('code', 'release', prepared.codeRelease, '--latest-live')).code, 0);
    const codeStatus = await cliP('site', 'status');
    assert.match(codeStatus.stdout, new RegExp(`^Version    ${reviewedForCode} .* · code cd_[0-9a-f]+ \\(publish it with --expect ${reviewedForCode}\\)$`, 'm'));
    assert.match(codeStatus.stdout, new RegExp(`live code is now ${prepared.codeRelease}: this preview cannot be published \\(PUBLISH_CODE_CHANGED\\)`));
    const codeJson = JSON.parse((await cliP('site', 'status', '--json')).stdout).previewVersion;
    assert.notEqual(codeJson.code_release, codeJson.live_code_release);
    assert.equal(codeJson.live_code_release, prepared.codeRelease);
    const liveBeforeCode = await object('refs/live.json');
    const codeChanged = await cliP('publish', 'help', '--expect', reviewedForCode);
    assert.equal(codeChanged.code, 1);
    assert.match(codeChanged.stdout + codeChanged.stderr, /PUBLISH_CODE_CHANGED|Live code changed since the preview/);
    assert.match(codeChanged.stderr, /Review the preview again: `foliwake preview help`/);
    assert.deepEqual(await object('refs/live.json'), liveBeforeCode, 'refs/live.json unchanged');
    // Preview again (rendered with the live code): accepted.
    const rereviewed = /--expect (sr_[0-9a-f]{32})/.exec((await cliP('preview', 'help')).stdout)[1];
    const accepted = await cliP('publish', 'help', '--expect', rereviewed, '--wait', '--json');
    assert.equal(accepted.code, 0, accepted.stdout + accepted.stderr);
    assert.equal(JSON.parse(accepted.stdout).state, 'done');
    // Leave a full preview (every page) for the dashboard test below.
    assert.equal((await cliP('preview')).code, 0);
  });

  test('dashboard and CLI on one engine path: two tabs, a stale tab is refused; the dashboard version works in the CLI; a failed sync keeps snapshot and preview; nothing reaches live without Publish', async () => {
    const a = await admin(file, { env: { FOLIWAKE_PLUGINS: env.FOLIWAKE_PLUGINS, FIXTURE_DOCS_TOKEN: TOKEN, FOLIWAKE_SETTLE_DELAY_MS: '50' } });
    const { page, context } = await openPage();
    await signInPage(page, a, 'p');
    const tab2 = await context.newPage(); // same session, second tab
    tab2.on('console', (m) => {
      if (m.type() === 'error' && !/status of (401|403|404|409|422|501)/.test(m.text())) observed.at(-1).console.push(`tab2: ${m.text()}`);
    });
    await go(page, '#/sites/p/pages');
    await openDisclosure(page, 'technical-details');
    await openDisclosure(page, 'recent-activity');
    await page.getByTestId('preview-release').waitFor();
    // The dashboard shows the code the preview was rendered with and the code live runs.
    const previewCode = (await page.getByTestId('preview-code-release').innerText()).trim();
    assert.match(previewCode, /^cd_[0-9a-f]+$/);
    assert.equal((await page.getByTestId('live-code-release').innerText()).trim(), previewCode);
    // The limits are stated on the page.
    assert.match(await page.getByTestId('operations-note').innerText(), /kept in memory[\s\S]*lost when the admin restarts[\s\S]*Only a sync can be cancelled/);
    assert.match(await page.getByTestId('undo-where').innerText(), /Take off live…[\s\S]*History/);
    await tab2.goto(`${a.origin}/#/sites/p/pages`);
    await openDisclosure(tab2, 'technical-details');
    await openDisclosure(tab2, 'recent-activity');
    await tab2.getByTestId('preview-release').waitFor();
    const seenByTab2 = await tab2.getByTestId('preview-release').innerText();

    // Tab 1: sync & preview the docs source (two separate engine operations); live unchanged.
    const liveBefore = await object('refs/live.json');
    await docs('r4', 'Docs v4.');
    // Redesign: "Update" (formerly Update this source, Sync & preview) is an action of the source's drawer on Sources.
    await go(page, '#/sites/p/sources');
    await openSource(page, 'docs');
    await page.getByTestId('source-update-docs').click();
    const job = page.locator('[data-testid="sync-docs"][data-state="succeeded"]').first();
    await job.waitFor();
    assert.match(await job.innerText(), /Sync docs succeeded[\s\S]*Preview succeeded/);
    await go(page, '#/sites/p/pages');
    await openDisclosure(page, 'technical-details');
    await page.getByTestId('preview-release').filter({ hasNotText: seenByTab2 }).waitFor();
    assert.deepEqual(await object('refs/live.json'), liveBefore, 'live changes only through Publish');
    const reviewed = await page.getByTestId('preview-release').innerText();

    // Tab 2 still shows the older preview: the server refuses to resolve its selection against it (the
    // selection is bound to the reviewed preview), so nothing is submitted; live unchanged.
    await tab2.locator('tr[data-path="/questions"]').getByRole('checkbox').check();
    await tab2.getByRole('button', { name: /^Publish \d+ pages?…$/ }).click();
    await tab2.getByTestId('selection-error').filter({ hasText: 'The preview changed since you reviewed it: review the pages again.' }).waitFor();
    assert.equal(await tab2.getByRole('dialog').count(), 0, 'no confirmation for an older preview');
    assert.deepEqual(await object('refs/live.json'), liveBefore);

    // A failed sync (alone and before a preview) keeps the selection and refs/preview.json.
    const previewBytes = await object('refs/preview.json');
    await docs('r5', 'Docs v5.', { fail: true });
    await go(page, '#/sites/p/sources');
    await openSourceDetails(page, 'docs'); // fetch-only and the source states are under its drawer's troubleshooting disclosure
    await page.locator('[data-source="docs"]').getByRole('button', { name: /^Fetch without updating preview/ }).click();
    await page.locator('[data-testid="sync-docs"][data-state="failed"]').first().waitFor();
    await openSourceDetails(page, 'docs');
    await page.getByTestId('kept-docs').filter({ hasText: 'upstream r4' }).waitFor();
    // «Update preview» (step 1 of the Pages path strip) always fetches the snapshot sources first.
    await go(page, '#/sites/p/pages');
    await openDisclosure(page, 'technical-details');
    await openDisclosure(page, 'recent-activity');
    await page.getByTestId('take-into-preview').click();
    await page.locator('[data-testid="job-preview"][data-state="failed"]').first().waitFor();
    assert.deepEqual(await object('refs/preview.json'), previewBytes, 'refs/preview.json byte-identical');
    assert.equal(await page.getByTestId('preview-release').innerText(), reviewed);
    await page.getByTestId('preview-current').filter({ hasText: 'Matches the selected snapshots' }).waitFor();

    // The version reviewed in the dashboard is accepted by the CLI (one engine path). The latest
    // docs sync failed, so the engine still asks to name the previously accepted snapshot explicitly.
    const blocked = await cliP('publish', docsPage, '--expect', reviewed, '--json');
    assert.notEqual(blocked.code, 0);
    assert.match(blocked.stdout + blocked.stderr, /SOURCE_SYNC_REJECTED/);
    const cliPublish = await cliP('publish', docsPage, '--expect', reviewed, '--use-selected', 'docs', '--json');
    assert.equal(cliPublish.code, 0, cliPublish.stdout + cliPublish.stderr);
    assert.match(await liveBody('/docs/a'), /Docs v4\./);
    assert.ok(!(await page.content()).includes(TOKEN), 'no credential value in the page');
    await page.collect();
    await context.close();
    await a.stop();
    for (const text of [a.stdout, a.stderr]) assert.ok(!text.includes(TOKEN));
  });
});

// Makes a skipped store suite visible in the summary line (`# skipped 1`), with its reason.
if (STORE_SKIP) test('SeaweedFS-dependent acceptance tests (two-site suite and storage diagnostics)', { skip: STORE_SKIP }, () => {});

test('AC7 no console errors, no CSP violations and no external network requests (the browser never talks to S3 or a CDN)', () => {
  assert.ok(observed.length >= 10, `pages observed: ${observed.length}`);
  // A server failure names the subtest whose page saw it, the answer and the admin's own report of it.
  const adminFailures = adminOutputs.flatMap((a) => a.stderr.split('\n').filter((line) => / failed: /.test(line)));
  for (const record of observed) {
    const where = `in "${record.test}"${record.serverErrors.length ? `\n${record.serverErrors.join('\n')}` : ''}${adminFailures.length ? `\nadmin: ${adminFailures.join('\nadmin: ')}` : ''}`;
    assert.deepEqual(record.console, [], `console errors/warnings ${where}`);
    assert.deepEqual(record.csp, [], 'CSP violations');
    assert.deepEqual(record.external, [], 'external requests');
  }
});
