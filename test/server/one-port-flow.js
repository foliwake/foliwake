// The owner's flow against a running `foliwake server`, over HTTP and the real CLI. Shared by
// test/server/one-port-server.test.js (a local process) and deploy/docker/smoke-test.mjs (the image).
//
// target: {
//   origin             'http://localhost:<port>' (the server's public origin)
//   ownerEmail         FOLIWAKE_OWNER_EMAIL of the server
//   port               the published port (requests go to 127.0.0.1:<port> with the right Host)
//   logs()             everything the server printed so far
//   shell(script)      runs a POSIX shell script where the server runs (its `foliwake`, its data folder in $DATA)
//   restart()          stops and starts the server on the same data
//   historyDomain      the server's history domain (default history.localhost)
// }
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
/** The command line that the flow runs: this checkout's, or another one's entry file (a published version). */
const CLI = process.env.FOLIWAKE_SMOKE_CLI ?? path.join(REPO, 'src/cli/foliwake.js');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A request to 127.0.0.1:<port> for `url` (its host becomes the Host header): { status, headers, body }. */
export function request(port, url, { method = 'GET', headers = {}, body } = {}) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: `${target.pathname}${target.search}`, headers: { host: target.host, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const cookiesOf = (response) => (response.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]);

/** Waits until the server printed its ready line `count` times; the text printed since the previous one. */
export async function waitReady(target, count = 1, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const text = await target.logs();
    const parts = text.split('Foliwake is ready at ');
    if (parts.length > count) return parts[count];
    if (Date.now() > deadline) throw new Error(`the server did not become ready:\n${text}`);
    await sleep(300);
  }
}

/** The owner's one-time link from the first start's log, used once: the session cookie. */
export async function signInWithLink(target, startLog) {
  const link = /one-time sign-in link \([^)]*\): (\S+)/.exec(startLog)?.[1];
  assert.ok(link, `the first start prints the owner's sign-in link:\n${startLog}`);
  assert.equal(new URL(link).origin, target.origin);
  const response = await request(target.port, link);
  assert.equal(response.status, 302, response.body);
  const session = cookiesOf(response).find((c) => c.includes('session_token='));
  assert.ok(session, 'a session cookie');
  const again = await request(target.port, link);
  assert.ok(!cookiesOf(again).some((c) => c.includes('session_token=') && !c.endsWith('=')), 'the link works once');
  return session;
}

/** The dashboard knows the session. */
export async function assertDashboard(target, session) {
  const page = await request(target.port, `${target.origin}/`);
  assert.equal(page.status, 200);
  assert.match(page.body, /<div id="root"|<script/);
  const who = await request(target.port, `${target.origin}/api/session`, { headers: { cookie: session } });
  assert.equal(who.status, 200, who.body);
  assert.ok(who.body.includes(target.ownerEmail), who.body);
}

/** The dashboard's headers for core calls: the session cookie, its CSRF value and a same-origin fetch. */
export async function dashboardHeaders(target, session) {
  const who = await request(target.port, `${target.origin}/api/session`, { headers: { cookie: session } });
  const csrf = JSON.parse(who.body).csrf;
  return { cookie: session, 'x-foliwake-csrf': csrf, 'sec-fetch-site': 'same-origin' };
}

/** Core through the dashboard's session on the one port (`/api/rpc` without a token goes to the admin, not the API). */
export async function assertDashboardCore(target, session) {
  const headers = { ...(await dashboardHeaders(target, session)), accept: 'application/json' };
  const me = await request(target.port, `${target.origin}/api/rpc/account.me`, { headers });
  assert.equal(me.status, 200, me.body);
  assert.ok(me.body.includes(target.ownerEmail), me.body);
  const meUrl = `${target.origin}/api/rpc/account.me`;
  const cookieOnly = await request(target.port, meUrl, { headers: { cookie: session } });
  assert.equal(cookieOnly.status, 403, 'the cookie alone (a link) makes no core call');
  const anonymous = await request(target.port, `${target.origin}/api/rpc/account.me`, { headers: { accept: 'application/json' } });
  assert.notEqual(anonymous.status, 200, 'no session, no answer');
}

/**
 * `foliwake login <origin>` on this computer (isolated settings), approved in the "browser" with the
 * session. The signed-in client: { home, env, whoami, close() }.
 */
export async function cliLogin(target, session) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'foliwake-smoke-cli-'));
  const env = { ...process.env, FOLIWAKE_CONFIG_DIR: path.join(home, '.config'), NODE_NO_WARNINGS: '1', GIT_AUTHOR_NAME: 'smoke', GIT_AUTHOR_EMAIL: 'smoke@example.com', GIT_COMMITTER_NAME: 'smoke', GIT_COMMITTER_EMAIL: 'smoke@example.com' };
  delete env.FOLIWAKE_CONFIG;
  delete env.FOLIWAKE_SERVER;
  delete env.FOLIWAKE_TOKEN;
  const cli = (args) => spawn(process.execPath, [CLI, ...args], { cwd: home, env });
  try {
    const login = cli(['login', target.origin, '--no-browser', '--insecure-storage']);
    let stderr = '';
    let stdout = '';
    login.stdout.on('data', (d) => (stdout += d));
    const code = await new Promise((resolve, reject) => {
      login.stderr.on('data', (d) => {
        stderr += d;
        const match = /Your one-time code: (\S+)/.exec(stderr);
        if (match) resolve(match[1]);
      });
      login.on('exit', () => reject(new Error(`login ended early:\n${stderr}`)));
    });
    const page = await request(target.port, `${target.origin}/device?code=${encodeURIComponent(code)}`, { headers: { cookie: session } });
    assert.equal(page.status, 200, page.body);
    const csrf = /name="csrf" value="([^"]+)"/.exec(page.body)?.[1];
    assert.ok(csrf, 'the approval page');
    const cookie = [session, ...cookiesOf(page)].join('; ');
    const approved = await request(target.port, `${target.origin}/device/approve`, {
      method: 'POST',
      headers: { cookie, origin: target.origin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf, code }).toString(),
    });
    assert.equal(approved.status, 200, approved.body);
    const exit = await new Promise((resolve) => login.on('exit', resolve));
    assert.equal(exit, 0, stderr);
    assert.match(stdout, new RegExp(`Signed in to ${target.origin.replace(/[.]/g, '\\.')}`));
    const whoami = cli(['whoami', '--server', target.origin]);
    let out = '';
    whoami.stdout.on('data', (d) => (out += d));
    whoami.stderr.on('data', (d) => (out += d));
    assert.equal(await new Promise((resolve) => whoami.on('exit', resolve)), 0, out);
    return { home, env, whoami: out, close: () => rmSync(home, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(home, { recursive: true, force: true });
    throw error;
  }
}

/** The token `cliLogin` keeps for `origin` (its file store, --insecure-storage). */
export function tokenOf(client, origin) {
  const file = path.join(client.env.FOLIWAKE_CONFIG_DIR, 'credentials.json');
  const token = JSON.parse(readFileSync(file, 'utf8'))[origin];
  assert.ok(token, `a token for ${origin}`);
  return token;
}

/** A remote command (core over HTTP with the CLI's token): `site status --server` of mytest. */
export async function assertRemoteSiteStatus(client, target) {
  const status = await run(client, ['site', 'status', '--site', 'mytest', '--server', target.origin]);
  assert.equal(status.code, 0, status.out);
  assert.match(status.out, /mytest/);
  return status.out;
}

/** `/api/rpc/account.me` on the public origin with these headers: { status, body }. */
const accountMe = (target, headers) =>
  request(target.port, `${target.origin}/api/rpc/account.me`, {
    headers: { accept: 'application/json', ...headers },
  });

/**
 * One address, two readers of `/api/rpc`: a Bearer token goes to the API, the session cookie to
 * the dashboard. A bad token next to a good cookie is refused, so the API (not the dashboard) took it.
 */
export async function assertRpcSplit(target, session, token) {
  const bearer = await accountMe(target, { authorization: `Bearer ${token}` });
  assert.equal(bearer.status, 200, bearer.body);
  assert.ok(bearer.body.includes(target.ownerEmail), bearer.body);
  const cookie = await accountMe(target, await dashboardHeaders(target, session));
  assert.equal(cookie.status, 200, cookie.body);
  assert.ok(cookie.body.includes(target.ownerEmail), cookie.body);
  const forged = await accountMe(target, { authorization: 'Bearer fwk_not-a-token', cookie: session });
  assert.equal(forged.status, 401, forged.body);
  assert.match(forged.body, /TOKEN_INVALID/);
}

/**
 * A sign-in key reaches the API and a session the dashboard, but both count against the 120 whole files a minute of one
 * account: after 60 of each, the next one of either is refused.
 */
export async function assertSharedFilesLimit(target, session, token) {
  const url = `${target.origin}/api/sites/mytest/files/${'0'.repeat(64)}.png`;
  const callers = [{ authorization: `Bearer ${token}` }, await dashboardHeaders(target, session)];
  const put = async (headers) => (await fetch(url, { method: 'PUT', headers, body: 'x' })).status;
  for (const headers of callers) {
    for (let sent = 0; sent < 60; sent += 1) assert.notEqual(await put(headers), 429, `request ${sent}`);
  }
  for (const headers of callers) assert.equal(await put(headers), 429);
}

/** Runs this checkout's CLI as the signed-in computer: { code, out }. */
/** `out`: everything the command printed; `stdout` alone is what `--json` answers. */
function run(client, args, cwd = client.home) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env: client.env });
    let out = '';
    let stdout = '';
    child.stdout.on('data', (d) => {
      out += d;
      stdout += d;
    });
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out, stdout }));
  });
}

/**
 * The owner's flow on this computer: `foliwake create mytest --create-site` makes the project folder,
 * commits it and creates the site on the server (sites.create: a folder of the default storage,
 * release 1 from the commit). Its home page is in the project (content/index.md).
 */
export async function createSiteWithCli(client) {
  const created = await run(client, ['create', 'mytest', '--create-site', '--no-interactive']);
  assert.equal(created.code, 0, created.out);
  assert.match(created.out, /mytest/);
  return created.out;
}

/**
 * The project's pages to live from the project folder (#122/#123): `foliwake preview` pushes content/
 * to the site's `cli-push` source and rebuilds its preview, `foliwake publish --yes` publishes the pages
 * that preview changed.
 */
export async function publishFromProject(client) {
  const project = path.join(client.home, 'mytest');
  const preview = await run(client, ['preview'], project);
  assert.equal(preview.code, 0, preview.out);
  const published = await run(client, ['publish', '--yes'], project);
  assert.equal(published.code, 0, published.out);
}

/** A project without a link to a site: `foliwake page check` runs the engine of the instance on it, in Docker. */
export async function checkLocalProject(client) {
  const created = await run(client, ['create', 'plain', '--no-connect', '--no-interactive']);
  assert.equal(created.code, 0, created.out);
  const checked = await run(client, ['page', 'check'], path.join(client.home, 'plain'));
  assert.equal(checked.code, 0, checked.out);
  return checked.out;
}

/** Live on *.live.localhost:<port>, without a restart after the site appeared. */
export async function assertLive(target) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const page = await request(target.port, `http://mytest.live.localhost:${target.port}/`);
    if (page.status === 200) return assert.match(page.body, target.homeText);
    if (Date.now() > deadline) assert.fail(`live answered ${page.status}: ${page.body}`);
    await sleep(500);
  }
}

/**
 * The dashboard's "Open preview" / "Open live" addresses (#26): the public origin's port, never the
 * listener defaults 8080/8081 (in Docker the published port differs from the container's).
 */
export async function assertDashboardLinks(target, session) {
  const url = `${target.origin}/api/sites/mytest/release`;
  const view = await request(target.port, url, { headers: { cookie: session } });
  assert.equal(view.status, 200, view.body);
  const { links } = JSON.parse(view.body);
  assert.equal(new URL(links.live.base).port, String(target.port), links.live.base);
  assert.equal(new URL(links.preview.base).port, String(target.port), links.preview.base);
  assert.match(links.live.base, /^http:\/\/mytest(--default)?\.live\.localhost:/);
  assert.equal(links.preview.base, `http://mytest.preview.localhost:${target.port}`);
}

/** Preview: closed without credentials; a signed-in browser gets in through the hand-over. */
export async function assertPreview(target, session) {
  const url = `http://mytest.preview.localhost:${target.port}/`;
  assert.equal((await request(target.port, url)).status, 401, 'no credentials, not a browser: 401');
  const first = await request(target.port, url, { headers: { accept: 'text/html' } });
  assert.equal(first.status, 302);
  const access = first.headers.location;
  assert.equal(new URL(access).origin, target.origin);
  const signedOut = await request(target.port, access);
  assert.equal(signedOut.status, 302);
  assert.match(signedOut.headers.location, /\/auth\/sign-in\?returnTo=/, 'signed out: to the sign-in page');
  const ticket = await request(target.port, access, { headers: { cookie: session } });
  assert.equal(ticket.status, 302, ticket.body);
  const enter = await request(target.port, ticket.headers.location);
  assert.equal(enter.status, 302, enter.body);
  assert.equal(enter.headers.location, '/');
  const cookie = cookiesOf(enter).find((c) => c.startsWith('foliwake_preview='));
  assert.ok(cookie);
  assert.equal((await request(target.port, ticket.headers.location)).status, 403, 'a ticket works once');
  const page = await request(target.port, url, { headers: { cookie, accept: 'text/html' } });
  assert.equal(page.status, 200, page.body);
  assert.match(page.body, target.homeText);
  const elsewhere = await request(target.port, `http://other.preview.localhost:${target.port}/`, { headers: { cookie } });
  assert.notEqual(elsewhere.status, 200, 'the cookie is bound to its host');
}

/** After a restart: the same data, no new owner link, the session and the site still work. */
export async function assertRestart(target, session) {
  await target.restart();
  const startLog = await waitReady(target, 2);
  assert.doesNotMatch(startLog, /one-time sign-in link/, 'the owner exists: no new link');
  assert.match(startLog, /account link --email/);
  const who = await request(target.port, `${target.origin}/api/session`, { headers: { cookie: session } });
  assert.equal(who.status, 200, who.body);
  await assertLive(target);
}

/** The dashboard's CSRF token for this session (`/api/session`). */
async function csrfOf(target, session) {
  const who = await request(target.port, `${target.origin}/api/session`, { headers: { cookie: session } });
  return JSON.parse(who.body).csrf;
}

/** The published versions of mytest, newest first, as the dashboard lists them. */
async function releases(target, session) {
  const url = `${target.origin}/api/sites/mytest/history`;
  const listed = await request(target.port, url, { headers: { cookie: session } });
  assert.equal(listed.status, 200, listed.body);
  const { entries } = JSON.parse(listed.body);
  assert.ok(entries.length >= 2, `a past version and the current one:\n${listed.body}`);
  return entries.map((entry) => entry.release);
}

/** History > open: the single-use entry URL of a version on the one port. */
async function openRelease(target, session, release) {
  const opened = await request(target.port, `${target.origin}/api/sites/mytest/history/${release}/open`, {
    method: 'POST',
    headers: {
      cookie: session,
      origin: target.origin,
      'content-type': 'application/json',
      'x-foliwake-csrf': await csrfOf(target, session),
    },
    body: '{}',
  });
  assert.equal(opened.status, 200, opened.body);
  return JSON.parse(opened.body).url;
}

/** Opens `release` through its grant: the entry URL, the page URL and the history cookie. */
async function enterRelease(target, session, release) {
  const url = await openRelease(target, session, release);
  const entry = new URL(url);
  const domain = target.historyDomain ?? 'history.localhost';
  assert.equal(entry.host, `r-${release.slice(3)}--mytest.${domain}:${target.port}`);
  const page = `${entry.protocol}//${entry.host}/`;
  assert.equal((await request(target.port, page)).status, 401, 'no grant, no history');
  const entered = await request(target.port, url);
  assert.equal(entered.status, 303, entered.body);
  assert.equal((await request(target.port, url)).status, 403, 'a grant works once');
  return { page, cookie: cookiesOf(entered).join('; ') };
}

const bannerOf = (release) => new RegExp(`<foliwake-history-banner [^>]*data-release="${release}"`);

/**
 * Website history on the one port: a signed-in admin opens versions from the dashboard; each is served
 * on `r-<release>--mytest.<history domain>:<port>` under the history banner. The oldest (the site's
 * first release, before the project's pages) has no home page; the newest shows it.
 */
export async function assertHistory(target, session) {
  const all = await releases(target, session);
  const past = await enterRelease(target, session, all.at(-1));
  const old = await request(target.port, past.page, { headers: { cookie: past.cookie } });
  assert.equal(old.status, 404, old.body);
  assert.match(old.body, bannerOf(all.at(-1)));
  assert.match(old.body, /did not exist in this published version/);
  const current = await enterRelease(target, session, all[0]);
  const shown = await request(target.port, current.page, { headers: { cookie: current.cookie } });
  assert.equal(shown.status, 200, shown.body);
  assert.match(shown.body, bannerOf(all[0]));
  assert.match(shown.body, target.homeText);
}

/** Test values of the Drupal editor connection `assertIntegration` writes (never real secrets). */
export const INTEGRATION_ENV = {
  MYTEST_SERVICE_TOKEN: 'one-port-test-service-token-0123456789abcdef',
  MYTEST_FRESHNESS_TOKEN: 'one-port-test-freshness-token',
  MYTEST_REVIEW_USER: 'reviewer',
  MYTEST_REVIEW_PASSWORD: 'one-port-test-review-password',
};

/** A connections file binding a Drupal (not called here) to mytest's project pages. */
export const CONNECTIONS = {
  version: 1,
  connections: [
    {
      id: 'mytest',
      site: 'mytest',
      sourceId: 'content',
      languages: ['en'],
      serviceTokenEnv: 'MYTEST_SERVICE_TOKEN',
      freshness: {
        baseUrl: 'http://127.0.0.1:9',
        tokenEnv: 'MYTEST_FRESHNESS_TOKEN',
        allowPrivateHosts: ['127.0.0.1'],
      },
      review: { basicUserEnv: 'MYTEST_REVIEW_USER', basicPasswordEnv: 'MYTEST_REVIEW_PASSWORD' },
    },
  ],
};

/**
 * The Drupal editor integration on the one port (a connections file in the data folder, the server
 * restarted): Drupal's API answers on review.<domain>:<port> with the service token only, and names
 * that host as the review base; review pages ask for their Basic login.
 */
export async function assertIntegration(target, reviewHost = 'review.localhost') {
  const origin = `http://${reviewHost}:${target.port}`;
  const capabilities = `${origin}/integration/v1/connections/mytest/capabilities`;
  const bearer = { authorization: `Bearer ${INTEGRATION_ENV.MYTEST_SERVICE_TOKEN}` };
  const answer = await request(target.port, capabilities, { headers: bearer });
  assert.equal(answer.status, 200, answer.body);
  const body = JSON.parse(answer.body);
  assert.equal(body.site, 'mytest');
  assert.equal(body.reviewBaseUrl, `${origin}/review`);
  assert.equal((await request(target.port, capabilities)).status, 401, 'no service token, no API');
  const wrong = await request(target.port, capabilities, { headers: { authorization: 'Bearer not-the-token' } });
  assert.equal(wrong.status, 401);
  const review = await request(target.port, `${origin}/review/rt_${'0'.repeat(32)}/`);
  assert.equal(review.status, 404, 'an unknown review target');
  const elsewhere = await request(target.port, `${target.origin}/integration/v1/connections/mytest/capabilities`, {
    headers: bearer,
  });
  assert.notEqual(elsewhere.status, 200, 'the API answers on the review host only');
}

/** Runs the CLI as a pipeline does: FOLIWAKE_SERVER and FOLIWAKE_TOKEN, no sign-in on this computer. */
function runAsPipeline(client, target, token, args) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'foliwake-ci-'));
  const config = path.join(home, '.config');
  const env = { ...client.env, FOLIWAKE_CONFIG_DIR: config, FOLIWAKE_SERVER: target.origin, FOLIWAKE_TOKEN: token };
  return run({ home, env }, args).finally(() => rmSync(home, { recursive: true, force: true }));
}

/**
 * One step back on mytest as the owner's plan names it (`release rollback --json` changes nothing):
 * { to, live }. The command line compares both releases before it asks the server to roll back, so a
 * rollback that is to be refused for the role alone needs releases that exist.
 */
async function stepBackOf(client, target) {
  const plan = await run(client, ['release', 'rollback', '--site', 'mytest', '--server', target.origin, '--json']);
  assert.equal(plan.code, 0, plan.out);
  const { to, live } = JSON.parse(plan.stdout);
  assert.match(to, /^sr_[0-9a-f]{32}$/);
  assert.match(live, /^sr_[0-9a-f]{32}$/);
  return { to, live };
}

/**
 * A CI key (`account keys create`): shown once, kept as a hash; it may deploy mytest's code and read
 * its status, not roll back, not make keys; revoked, it stops working. The audit names both changes.
 */
export async function assertCiKey(client, target) {
  const create = ['account', 'keys', 'create', '--site', 'mytest', '--label', 'ci test'];
  const made = await run(client, [...create, '--server', target.origin, '--json']);
  assert.equal(made.code, 0, made.out);
  const { key, ciKey } = JSON.parse(made.stdout);
  assert.match(key, /^fwci_/);
  const ci = (args) => runAsPipeline(client, target, key, args);
  const status = await ci(['site', 'status', '--site', 'mytest']);
  assert.equal(status.code, 0, status.out);
  const project = path.join(client.home, 'mytest');
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: project, encoding: 'utf8' }).trim();
  const deployed = await ci(['code', 'deploy', '--site', 'mytest', '--rev', head, '--json']);
  assert.ok([0, 3].includes(deployed.code), deployed.out);
  const { to, live } = await stepBackOf(client, target);
  const rollback = await ci(['release', 'rollback', to, '--site', 'mytest', '--expect', live, '--yes']);
  assert.notEqual(rollback.code, 0);
  assert.match(rollback.out, /ROLE_FORBIDS|role/i);
  assert.equal((await stepBackOf(client, target)).live, live, 'live is the release it was');
  const another = await ci(['account', 'keys', 'create', '--site', 'mytest', '--label', 'escalation']);
  assert.notEqual(another.code, 0, 'a CI key makes no keys');
  const listed = await run(client, ['account', 'keys', 'list', '--server', target.origin, '--json']);
  assert.ok(!listed.out.includes(key), 'the key is never listed');
  assert.ok(JSON.parse(listed.stdout).ci.some((k) => k.id === ciKey.id));
  const revoked = await run(client, ['account', 'keys', 'revoke', ciKey.id, '--yes', '--server', target.origin]);
  assert.equal(revoked.code, 0, revoked.out);
  assert.notEqual((await ci(['site', 'status', '--site', 'mytest'])).code, 0, 'revoked: refused');
  return { key, id: ciKey.id };
}
