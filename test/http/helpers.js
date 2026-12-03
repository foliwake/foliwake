// An API listener over a fake runtime with real accounts and the built-in
// adapter, and a browser-like sign-in and approval of a code.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { memoryMail } from '../../dist/auth/mail.js';
import { openServerAuth } from '../../dist/auth/server-auth.js';
import { startApiServer } from '../../dist/http/server.js';
import { fakeRuntime } from '../core/helpers.js';

export const OWNER = 'owner@example.com';
export const AUTH_ENV = { FOLIWAKE_AUTH_SECRET: 's'.repeat(40) };

/**
 * A listener whose first account (OWNER) is admin of the default organisation. `setup(accounts)` adds
 * more; `openAuth` replaces the server's auth (another adapter).
 */
export async function startTestApi({ org, deviceFlow = { intervalS: 1 }, runtime = fakeRuntime({ org }).runtime, setup = () => {}, openAuth, ...options } = {}) {
  // As behind a gateway: each simulated browser comes from its own address (X-Forwarded-For), so
  // Better Auth's per-address limit on link verification does not mix the tests' many sign-ins.
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-test-api-'));
  const mail = memoryMail();
  let auth;
  const api = await startApiServer({
    runtime,
    port: 0,
    deviceFlow,
    trustProxy: true,
    openAuth: async (publicOrigin) => {
      auth = openAuth ? await openAuth(publicOrigin, dir) : await openServerAuth({ configFile: path.join(dir, 'foliwake.config.json'), publicOrigin, mail, env: AUTH_ENV });
      auth.accounts.bootstrap(OWNER, { installationAdmin: false });
      setup(auth.accounts);
      return auth;
    },
    ...options,
  });
  return {
    api,
    base: api.publicOrigin,
    dir,
    mail,
    get auth() {
      return auth;
    },
    async close() {
      await api.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export const postJson = (base, route, body, headers = {}) =>
  fetch(`${base}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

export const postForm = (base, route, fields, headers = {}) =>
  fetch(`${base}${route}`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base, ...headers }, body: new URLSearchParams(fields).toString() });

/** Signs a browser in as `email` with a one-time link (as the server command prints it), through the listener. The session cookie. */
export async function signInAs(t, email = OWNER) {
  const link = await t.auth.adapter.issueSignInLink(email, '/device');
  assert.equal(new URL(link).origin, t.base);
  const response = await fetch(link, { redirect: 'manual', headers: { 'x-forwarded-for': nextAddress() } });
  assert.equal(response.status, 302, await response.text());
  const cookie = response.headers.getSetCookie().find((c) => c.includes('session_token='));
  assert.ok(cookie, 'a session cookie');
  return cookie.split(';')[0];
}

/** The approval page for a code: its CSRF value and the cookies to post with. */
export async function openApproval(base, session, code = '') {
  const entry = await openCodePage(base, session);
  if (!code || entry.status !== 200) return entry;
  // As a person does it: the code typed into the page's form, never carried in the link.
  const response = await postForm(base, '/device', { csrf: entry.csrf, code }, { cookie: entry.cookie });
  return { ...pageOf(response, await response.text()), cookie: entry.cookie };
}

/** GET /device: the page where the code is typed. */
async function openCodePage(base, session) {
  const response = await fetch(`${base}/device`, { headers: { cookie: session }, redirect: 'manual' });
  const csrfCookie = response.headers.getSetCookie().find((c) => c.startsWith('foliwake_device_csrf='))?.split(';')[0];
  return { ...pageOf(response, await response.text()), cookie: [session, csrfCookie].filter(Boolean).join('; ') };
}

const pageOf = (response, page) => ({
  status: response.status,
  page,
  csrf: /name="csrf" value="([^"]+)"/.exec(page)?.[1],
  location: response.headers.get('location'),
});

/** What a person does in the browser: sign in, open the code, approve (or deny). */
export async function decideInBrowser(t, userCode, { approve = true, email = OWNER } = {}) {
  const session = await signInAs(t, email);
  const { csrf, cookie, page } = await openApproval(t.base, session, userCode);
  assert.ok(csrf && page.includes('action="/device/approve"'), `the approval page shows the code: ${page}`);
  const response = await postForm(t.base, approve ? '/device/approve' : '/device/deny', { csrf, code: userCode }, { cookie });
  assert.equal(response.status, 200, await response.text());
}

export async function startSignIn(base, client = 'test') {
  const response = await postJson(base, '/api/auth/device/code', { client, host: 'test-host' });
  assert.equal(response.status, 200);
  return response.json();
}

export const poll = async (base, deviceCode) => {
  const response = await postJson(base, '/api/auth/device/token', { device_code: deviceCode });
  return { status: response.status, body: await response.json() };
};

/** A key for `email`, through the whole device flow. */
export async function keyFor(t, email = OWNER, client = 'test') {
  const started = await startSignIn(t.base, client);
  await decideInBrowser(t, started.user_code, { email });
  await sleep(1100);
  const { body } = await poll(t.base, started.device_code);
  assert.match(body.access_token ?? '', /^fwk_/, JSON.stringify(body));
  return body.access_token;
}

let addresses = 0;
/** A distinct client address for each simulated browser. */
export const nextAddress = () => `10.${(++addresses >> 16) & 255}.${(addresses >> 8) & 255}.${addresses & 255}`;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
