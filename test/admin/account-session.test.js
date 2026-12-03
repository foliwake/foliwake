// The dashboard's account sessions: checked now (also for website history), sign-out that
// fails says so, nothing answers before the server's auth is open, and the gateway case.
import assert from 'node:assert/strict';
import net from 'node:net';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { adminAccounts } from '../../dist/admin/account-session.js';
import { sameOrigin } from '../../dist/admin/auth.js';
import { startAdminServer } from '../../dist/admin/server.js';
import { openServerAuth } from '../../dist/auth/server-auth.js';
import { folderSite, nextAddress, request, startAdmin, tempProject, writeConfig } from './helpers.js';

const ORIGIN = 'http://127.0.0.1:18199';
const ENV = { FOLIWAKE_AUTH_SECRET: 's'.repeat(40) };
const cleanup = [];
after(async () => {
  for (const fn of cleanup.reverse()) await fn();
});

async function opened() {
  const p = await tempProject(['alpha']);
  cleanup.push(() => rm(p.dir, { recursive: true, force: true }));
  const auth = await openServerAuth({ configFile: p.file, publicOrigin: ORIGIN, env: ENV });
  cleanup.push(() => auth.close());
  auth.accounts.bootstrap('owner@example.com', { installationAdmin: true });
  return auth;
}

/** A signed-in browser's cookie header, through the adapter itself. */
async function cookieFor(auth, email = 'owner@example.com') {
  const response = await auth.adapter.handle(new Request(await auth.adapter.issueSignInLink(email, '/')), nextAddress());
  return response.headers.getSetCookie().find((c) => c.includes('session_token=')).split(';')[0];
}

const reqWith = (cookie) => ({ headers: { cookie, host: '127.0.0.1:18199' }, url: '/api/session', method: 'GET', socket: { remoteAddress: '127.0.0.1' } });

describe('history asks the session itself, not a memory of it', () => {
  test('signed out through the adapter, disabled, or expired: history is closed at once', async () => {
    const auth = await opened();
    const accounts = adminAccounts({ auth: () => auth, publicOrigin: () => ORIGIN });
    const second = auth.accounts.store.createAccount({ email: 'second@example.com', installationAdmin: true });

    const signedOut = await cookieFor(auth);
    const a = await accounts.session(reqWith(signedOut));
    assert.equal(await accounts.alive(a.session.id), true);
    const out = await auth.adapter.handle(new Request(`${ORIGIN}/auth/api/sign-out`, { method: 'POST', headers: { cookie: signedOut, origin: ORIGIN, 'content-type': 'application/json' }, body: '{}' }), nextAddress());
    assert.equal(out.status, 200);
    assert.equal(await accounts.alive(a.session.id), false, 'signed out elsewhere (not through the dashboard)');

    const disabled = await cookieFor(auth, 'second@example.com');
    const b = await accounts.session(reqWith(disabled));
    assert.equal(await accounts.alive(b.session.id), true);
    auth.accounts.store.disableAccount(second.id);
    assert.equal(await accounts.alive(b.session.id), false, 'disabled account');

    const expiring = await cookieFor(auth);
    const c = await accounts.session(reqWith(expiring));
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(path.dirname(auth.accountsFile), 'auth.sqlite'));
    db.prepare('UPDATE session SET expiresAt = ?').run(new Date(Date.now() - 60_000).toISOString());
    db.close();
    assert.equal(await accounts.alive(c.session.id), false, 'expired session');
    assert.equal(await accounts.alive('never-seen'), false);
  });

  test('without installation authority: signed in with its grant, but history is closed; without any membership: refused', async () => {
    const auth = await opened();
    const accounts = adminAccounts({ auth: () => auth, publicOrigin: () => ORIGIN });
    const author = auth.accounts.store.createAccount({ email: 'author@example.com' });
    auth.accounts.store.setMembership('default', author.id, { role: 'author' });
    const answer = await accounts.session(reqWith(await cookieFor(auth, 'author@example.com')));
    assert.equal(answer.kind, 'signed-in');
    assert.equal(answer.session.grant.installation, false);
    assert.equal(await accounts.alive(answer.session.id), false, 'website history needs installation authority');
    auth.accounts.store.createAccount({ email: 'nobody@example.com' });
    assert.equal((await accounts.session(reqWith(await cookieFor(auth, 'nobody@example.com')))).kind, 'refused');
  });
});

describe('the sessions kept for history', () => {
  test('only the session cookie is kept, never the rest of the Cookie header', async () => {
    const auth = await opened();
    const seenHeaders = [];
    const spying = { ...auth, adapter: { ...auth.adapter, identify: async (request) => (seenHeaders.push(request.headers.get('cookie')), auth.adapter.identify(request)) } };
    const accounts = adminAccounts({ auth: () => spying, publicOrigin: () => ORIGIN });
    const cookie = await cookieFor(auth);
    const { session } = await accounts.session(reqWith(`theme=dark; other_app=secret-value; ${cookie}`));
    seenHeaders.length = 0;
    assert.equal(await accounts.alive(session.id), true);
    assert.deepEqual(seenHeaders, [cookie], 'history checks send the session cookie alone');
  });

  test('expired and rejected entries are removed when checked, and unseen ones are swept', async () => {
    const auth = await opened();
    let clock = Date.now();
    const accounts = adminAccounts({ auth: () => auth, publicOrigin: () => ORIGIN, now: () => clock });
    const a = await accounts.session(reqWith(await cookieFor(auth)));
    const b = await accounts.session(reqWith(await cookieFor(auth)));
    assert.equal(accounts.tracked(), 2);
    clock += 13 * 60 * 60 * 1000;
    assert.equal(await accounts.alive(a.session.id), false, 'unseen for more than 12 h');
    assert.equal(accounts.tracked(), 1, 'the expired entry is gone after its check');
    await accounts.session(reqWith(await cookieFor(auth))); // a later sign-in sweeps what nobody checks
    assert.equal(accounts.tracked(), 1, 'b was swept; only the new session is kept');
    assert.equal(await accounts.alive(b.session.id), false);

    clock = Date.now() + 14 * 60 * 60 * 1000;
    const rejected = await cookieFor(auth);
    const c = await accounts.session(reqWith(rejected));
    const before = accounts.tracked();
    await auth.adapter.handle(new Request(`${ORIGIN}/auth/api/sign-out`, { method: 'POST', headers: { cookie: rejected, origin: ORIGIN, 'content-type': 'application/json' }, body: '{}' }), nextAddress());
    assert.equal(await accounts.alive(c.session.id), false);
    assert.equal(accounts.tracked(), before - 1, 'a rejected entry is removed');
  });
});

describe('sign-out', () => {
  test('when the adapter does not end the session, the dashboard says so and the session stays', async () => {
    const auth = await opened();
    const refusing = { ...auth, adapter: { ...auth.adapter, handle: async (request, client) => (new URL(request.url).pathname.endsWith('/sign-out') ? new Response('{"message":"Too many requests"}', { status: 429 }) : auth.adapter.handle(request, client)) } };
    const accounts = adminAccounts({ auth: () => refusing, publicOrigin: () => ORIGIN });
    const cookie = await cookieFor(auth);
    const { session } = await accounts.session(reqWith(cookie));
    const res = { statusCode: 0, headers: [], appendHeader() {}, end() {} };
    const failure = await accounts.signOut(reqWith(cookie), res, session).catch((error) => error);
    assert.equal(failure.status, 502);
    assert.equal(failure.code, 'SIGN_OUT_FAILED');
    assert.equal(res.statusCode, 0, 'no 204 was written');
    assert.equal(await accounts.alive(session.id), true);
  });
});

describe('starting', () => {
  test('before the server’s auth is open, sessions and sign-in pages answer 503', async () => {
    const accounts = adminAccounts({ auth: () => null, publicOrigin: () => ORIGIN });
    assert.equal((await accounts.session(reqWith('x=y')).catch((error) => error)).status, 503);
    const res = { statusCode: 0, end() {} };
    assert.equal(await accounts.handleAuthRoute(reqWith(''), res, '/auth/sign-in'), true);
    assert.equal(res.statusCode, 503);
    assert.equal(await accounts.alive('anything'), false);
  });

  test('a request while `foliwake admin` opens its auth gets 503, not a crash', async () => {
    const p = await tempProject(['alpha']);
    cleanup.push(() => rm(p.dir, { recursive: true, force: true }));
    await writeConfig(p.file, { version: 1, sites: [folderSite('alpha')] });
    const port = await new Promise((resolve) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => {
        const { port: free } = s.address();
        s.close(() => resolve(free));
      });
    });
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const starting = startAdminServer({ configFile: p.file, port, history: false, openAuth: async (origin) => (await gate, openServerAuth({ configFile: p.file, publicOrigin: origin, env: ENV })) });
    const target = { port, origin: `http://127.0.0.1:${port}` };
    let early;
    for (let i = 0; i < 100 && !early; i++) {
      early = await request(target, { path: '/api/session' }).catch(() => null);
      if (!early) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(early.status, 503);
    assert.equal((await request(target, { path: '/auth/sign-in' })).status, 503);
    release();
    const admin = await starting;
    cleanup.push(() => admin.close());
    assert.equal((await request(target, { path: '/api/session' })).status, 200);
  });
});

describe('behind an https gateway', () => {
  const PUBLIC = 'https://admin.example.test';

  test('the Origin check takes only the https public origin, not http://<Host>', () => {
    const req = (origin) => ({ headers: { origin, host: 'admin.example.test' } });
    assert.equal(sameOrigin(req(PUBLIC), PUBLIC), true);
    assert.equal(sameOrigin(req('http://admin.example.test'), PUBLIC), false);
    assert.equal(sameOrigin(req('http://127.0.0.1:8099'), 'http://127.0.0.1:8099'), true, 'a plain loopback admin keeps working');
  });

  test('public host, Secure cookies, https Origin only, and sign-in limits per forwarded address', async () => {
    const p = await tempProject(['alpha']);
    cleanup.push(() => rm(p.dir, { recursive: true, force: true }));
    await writeConfig(p.file, { version: 1, sites: [folderSite('alpha')] });
    const admin = await startAdmin(p.file, { env: { FOLIWAKE_PUBLIC_ORIGIN: PUBLIC, FOLIWAKE_TRUST_PROXY: '1' } });
    cleanup.push(() => admin.stop());
    const host = 'admin.example.test';
    assert.equal((await request(admin, { path: '/api/session', host })).status, 200, 'the public host passes the Host rule');
    assert.equal((await request(admin, { path: '/api/session', host: 'other.example.test' })).status, 421);

    const auth = await openServerAuth({ configFile: p.file, publicOrigin: PUBLIC });
    cleanup.push(() => auth.close());
    auth.accounts.bootstrap('owner@example.com', { installationAdmin: true });
    const link = new URL(await auth.adapter.issueSignInLink('owner@example.com', '/'));
    assert.equal(link.origin, PUBLIC);
    const followed = await request(admin, { path: link.pathname + link.search, host, headers: { 'X-Forwarded-For': '203.0.113.7' } });
    assert.equal(followed.status, 302);
    const cookieLine = [].concat(followed.headers['set-cookie']).find((c) => c.includes('session_token='));
    // __Host-, not __Secure-: a site on a sibling host can set neither the name nor a Domain for it.
    assert.match(cookieLine, /^__Host-better-auth\.session_token=[^;]+;.*Secure/i);
    const cookie = cookieLine.split(';')[0];
    const { csrf } = (await request(admin, { path: '/api/session', host, headers: { Cookie: cookie } })).json;
    const post = (origin) => request(admin, { method: 'POST', path: '/api/config/validate', host, headers: { Cookie: cookie, Origin: origin, 'X-Foliwake-CSRF': csrf }, body: {} });
    assert.equal((await post('http://admin.example.test')).status, 403, 'a plain-http Origin of the same host is refused');
    assert.equal((await post(PUBLIC)).status, 200);

    // Better Auth's limit (5 link verifications a minute) counts the forwarded client, not the gateway.
    const statuses = [];
    for (let i = 0; i < 6; i++) {
      const next = new URL(await auth.adapter.issueSignInLink('owner@example.com', '/'));
      statuses.push((await request(admin, { path: next.pathname + next.search, host, headers: { 'X-Forwarded-For': '198.51.100.9' } })).status);
    }
    assert.deepEqual(statuses, [302, 302, 302, 302, 302, 429]);
    const other = new URL(await auth.adapter.issueSignInLink('owner@example.com', '/'));
    assert.equal((await request(admin, { path: other.pathname + other.search, host, headers: { 'X-Forwarded-For': '198.51.100.10' } })).status, 302, 'another client is not affected');
  });
});

test('the dashboard warns once when X-Forwarded-For arrives and the proxy is not trusted', async (t) => {
  const auth = await opened();
  const lines = [];
  t.mock.method(console, 'error', (line) => lines.push(line));
  const accounts = adminAccounts({ auth: () => auth, publicOrigin: () => ORIGIN });
  const page = { method: 'GET', url: '/auth/sign-in', socket: { remoteAddress: '127.0.0.1' } };
  for (let i = 0; i < 3; i++) {
    const req = { ...page, headers: { host: '127.0.0.1:18199', 'x-forwarded-for': `203.0.113.${i}` } };
    const res = { statusCode: 0, setHeader() {}, appendHeader() {}, end() {} };
    await accounts.handleAuthRoute(req, res, '/auth/sign-in');
  }
  const warnings = lines.filter((line) => /X-Forwarded-For/.test(line));
  assert.equal(warnings.length, 1, lines.join('\n'));
  assert.match(warnings[0], /^foliwake admin: .*FOLIWAKE_TRUST_PROXY/);
});
