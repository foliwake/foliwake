// Helpers for the admin server tests: start a REAL `foliwake admin`
// process (the CLI launcher, dist/ built by `pnpm test`), talk to it over
// HTTP with full control of Host/Origin/Cookie headers (node:http, because
// fetch() cannot set Host), and write temporary configuration files.
import '../isolate-ledger.js';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, realpath, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openServerAuth } from '../../dist/auth/server-auth.js';

let addresses = 0;
/** A distinct client address for each simulated sign-in. */
export const nextAddress = () => `10.${(++addresses >> 16) & 255}.${(addresses >> 8) & 255}.${addresses & 255}`;

/** The owner account the helpers sign in as. */
export const OWNER = 'owner@example.com';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const CLI = path.join(ROOT, 'src/cli/foliwake.js');

/** A temp project: content/code folders for each site id and the config file path (not written). */
export async function tempProject(siteIds = ['alpha', 'beta']) {
  // realpath: the admin server reports the configuration's real path (macOS tmpdir is a symlink).
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'foliwake-admin-')));
  for (const id of siteIds) {
    await mkdir(path.join(dir, `content-${id}`), { recursive: true });
    await mkdir(path.join(dir, `code-${id}`), { recursive: true });
  }
  return { dir, file: path.join(dir, 'foliwake.config.json') };
}

/** A site entry with one local folder source and relative paths. */
export function folderSite(id, { bucket = `foliwake-test-admin-${id}`, endpoint = 'http://127.0.0.1:8333', ...extra } = {}) {
  return {
    id,
    code: { root: `./code-${id}`, repository: null },
    sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: `./content-${id}` } }],
    storage: { endpoint, bucket },
    stateDir: `./state-${id}`,
    liveHosts: [`${id}.localhost`],
    previewBaseHost: `preview.${id}.localhost`,
    ...extra,
  };
}

export async function writeConfig(file, config) {
  const bytes = `${JSON.stringify(config, null, 2)}\n`;
  await writeFile(file, bytes);
  return bytes;
}

/**
 * Starts `foliwake admin --config <file> --port <port> [...args]` (0: a free port). Resolves when it
 * printed where to sign in. `stop()` sends SIGTERM and waits for the exit.
 * `signInLink()` makes the owner account on first use (as `account bootstrap`)
 * and returns a one-time sign-in link, as `account link` prints it.
 *
 * A start that does not print the login URL within `startTimeoutMs` fails the
 * caller only after the admin process was killed and has exited: a leaked
 * admin keeps its stdout/stderr pipes and child handle open in the test
 * process, so the test file would never end (a Linux hang seen in
 * test/admin/sources.test.js).
 */
export function startAdmin(file, { args = [], env = {}, port = 0, startTimeoutMs = 15000 } = {}) {
  const child = spawn(process.execPath, [CLI, 'admin', '--config', file, '--port', String(port), ...args], {
    cwd: ROOT,
    // As behind a gateway: each sign-in of the tests comes from its own address, so the per-address limit of
    // sign-in links (5 a minute) does not mix them.
    env: { ...process.env, FOLIWAKE_TRUST_PROXY: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  child.stderr.on('data', (d) => (stderr += d));
  const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL'); // the rejection below waits for the exit
    }, startTimeoutMs);
    child.stdout.on('data', (d) => {
      stdout += d;
      const listening = /Listening on 127\.0\.0\.1:(\d+) only\. Sign in by e-mail link at (\S+)\/auth\/sign-in/.exec(stdout);
      // [_, loopback origin, port]; the sign-in origin can be a public one (FOLIWAKE_PUBLIC_ORIGIN).
      const match = listening ? [listening[0], `http://127.0.0.1:${listening[1]}`, listening[1]] : null;
      if (match) {
        clearTimeout(timer);
        let auth = null;
        const openAuth = async () => (auth ??= await openServerAuth({ configFile: path.resolve(ROOT, file), publicOrigin: listening[2] }));
        resolve({
          child,
          origin: match[1],
          port: Number(match[2]),
          async signInLink(email = OWNER) {
            const opened = await openAuth();
            if (opened.accounts.store.accountCount() === 0) opened.accounts.bootstrap(OWNER, { installationAdmin: true });
            return opened.adapter.issueSignInLink(email, '/');
          },
          openAuth,
          get stdout() {
            return stdout;
          },
          get stderr() {
            return stderr;
          },
          stop: async () => {
            if (child.exitCode === null) child.kill('SIGTERM');
            const code = await exited;
            await auth?.close();
            return code;
          },
        });
      }
    });
    exited.then((code) => {
      clearTimeout(timer);
      const message = timedOut ? `admin did not start within ${startTimeoutMs} ms; it was killed and has exited` : `admin exited with ${code}`;
      reject(Object.assign(new Error(`${message}:\n${stdout}\n${stderr}`), { code, stdout, stderr, pid: child.pid, timedOut }));
    });
  });
}

/**
 * Polls `predicate` (sync or async) every 20 ms until it returns true; throws
 * `what` when it is still false after `timeoutMs`. For waiting on an
 * observable effect (a count, a process gone) instead of a fixed sleep.
 */
export async function waitFor(predicate, what, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`still not true after ${timeoutMs} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Runs the admin CLI expecting it to fail; resolves {code, stdout, stderr}. */
export function runAdminCli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'admin', ...args], { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => child.kill('SIGTERM'), 15000);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** One HTTP request with exact headers. Resolves {status, headers, text, json}. */
export function request(admin, { method = 'GET', path: p = '/', headers = {}, body, host } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port: admin.port,
        method,
        path: p,
        headers: {
          Host: host ?? `127.0.0.1:${admin.port}`,
          ...(data !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
          ...headers,
        },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let json;
          try {
            json = text ? JSON.parse(text) : undefined;
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

/** Signs in (a one-time e-mail link, followed) and returns a client that sends the cookie, CSRF header and same Origin. */
export async function signIn(admin, email) {
  const origin = admin.origin;
  const link = new URL(await admin.signInLink(email));
  const login = await request(admin, { path: link.pathname + link.search, headers: { 'X-Forwarded-For': nextAddress() } });
  if (login.status !== 302) throw new Error(`sign-in failed: ${login.status} ${login.text}`);
  const cookie = String([].concat(login.headers['set-cookie'] ?? []).find((c) => c.includes('session_token=')) ?? '').split(';')[0];
  const session = await request(admin, { path: '/api/session', headers: { Cookie: cookie } });
  const csrf = session.json.csrf;
  // Like the dashboard: the CSRF header on every call; a browser's same-origin GET has no Origin, only Sec-Fetch-Site.
  const sameOrigin = (method) => (method === 'GET' ? { 'Sec-Fetch-Site': 'same-origin' } : { Origin: origin });
  const csrfHeader = csrf === undefined ? {} : { 'X-Foliwake-CSRF': csrf }; // a refused session has none
  const call = (method, p, body, headers = {}) => {
    const sent = { Cookie: cookie, ...sameOrigin(method), ...csrfHeader, ...headers };
    return request(admin, { method, path: p, body, headers: sent });
  };
  return {
    cookie,
    csrf,
    get: (p, headers) => call('GET', p, undefined, headers),
    post: (p, body, headers) => call('POST', p, body, headers),
    put: (p, body, headers) => call('PUT', p, body, headers),
    login,
  };
}

/** Packages of the admin test plugins (test/admin/fixtures). */
export const GIT_PACKAGE = '@fixture/foliwake-admin-git';
export const HANG_PACKAGE = '@fixture/foliwake-admin-hanging';
export const COMMUNITY_PACKAGE = '@fixture/foliwake-fixture-pages';

/**
 * A deployment directory with plugins installed as real packages under
 * node_modules and a foliwake.plugins.json naming them (the foundation's
 * community fixture plus the admin fixtures: Git and hanging), optionally
 * also a package that is not installed. Returns the registry file.
 */
export async function installAdminPlugins(dir, { missing = false } = {}) {
  const { installPlugins } = await import('../sources/helpers.js');
  const { cp } = await import('node:fs/promises');
  await installPlugins(dir);
  for (const [name, folder] of [[GIT_PACKAGE, 'git-plugin'], [HANG_PACKAGE, 'hanging-plugin']]) {
    const target = path.join(dir, 'node_modules', ...name.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    await cp(path.join(ROOT, 'test', 'admin', 'fixtures', folder), target, { recursive: true });
  }
  const file = path.join(dir, 'foliwake.plugins.json');
  const packages = [COMMUNITY_PACKAGE, GIT_PACKAGE, HANG_PACKAGE, ...(missing ? ['@fixture/not-installed'] : [])];
  await writeFile(file, JSON.stringify({ version: 1, plugins: packages.map((name) => ({ package: name })) }, null, 2));
  return file;
}

/** A site entry that uses `sources` (relative paths). */
export function sourcesSite(id, sources, extra = {}) {
  return { ...folderSite(id, extra), sources };
}

/**
 * Signs a browser page in as the owner (or `email`): follows a one-time e-mail link from its own
 * address (see `nextAddress`), gives the page the session cookie, and opens the dashboard.
 */
export async function signInBrowser(page, admin, email) {
  const link = new URL(await admin.signInLink(email));
  const login = await request(admin, { path: link.pathname + link.search, headers: { 'X-Forwarded-For': nextAddress() } });
  if (login.status !== 302) throw new Error(`sign-in failed: ${login.status} ${login.text}`);
  const cookie = String([].concat(login.headers['set-cookie'] ?? []).find((c) => c.includes('session_token=')) ?? '').split(';')[0];
  const at = cookie.indexOf('=');
  await page.context().addCookies([{ name: cookie.slice(0, at), value: cookie.slice(at + 1), url: admin.origin, httpOnly: true, sameSite: 'Lax' }]);
  await page.goto(`${admin.origin}/`);
}
