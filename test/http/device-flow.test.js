// The device flow, CLI keys and the approval page of the API listener, over HTTP.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { OWNER, decideInBrowser, keyFor, nextAddress, openApproval, poll, postForm, postJson, signInAs, sleep, startSignIn, startTestApi } from './helpers.js';

const whoami = (base, key) => fetch(`${base}/api/rpc/whoami`, { headers: { authorization: `Bearer ${key}` } });
const coreCode = async (response) => (await response.json()).error?.data?.coreError?.code ?? null;

describe('device flow', () => {
  let t;
  before(async () => (t = await startTestApi()));
  after(() => t.close());

  test('start answers as RFC 8628 §3.2, with the approval page on this server', async () => {
    const started = await startSignIn(t.base);
    assert.match(started.user_code, /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
    assert.equal(started.verification_uri, `${t.base}/device`);
    // No code in it: a link that carries the code could be sent to someone else to approve.
    assert.equal(started.verification_uri_complete, `${t.base}/device`);
    assert.equal(started.interval, 1);
    assert.equal(started.expires_in, 600);
    assert.ok(started.device_code.length >= 40);
  });

  test('pending, then slow_down when polled too fast, then the key exactly once', async () => {
    const started = await startSignIn(t.base);
    assert.deepEqual((await poll(t.base, started.device_code)).body, { error: 'authorization_pending' });
    assert.deepEqual((await poll(t.base, started.device_code)).body, { error: 'slow_down' });
    await decideInBrowser(t, started.user_code.toLowerCase());
    await sleep(6100); // slow_down added 5 s to the interval
    const issued = await poll(t.base, started.device_code);
    assert.equal(issued.status, 200);
    assert.match(issued.body.access_token, /^fwk_/);
    assert.equal(issued.body.token_type, 'Bearer');
    await sleep(6100);
    assert.deepEqual((await poll(t.base, started.device_code)).body, { error: 'expired_token' });
  });

  test('denied in the browser: access_denied; an unknown device code: invalid_request', async () => {
    const started = await startSignIn(t.base);
    await decideInBrowser(t, started.user_code, { approve: false });
    assert.deepEqual((await poll(t.base, started.device_code)).body, { error: 'access_denied' });
    assert.deepEqual((await poll(t.base, 'x'.repeat(43))).body, { error: 'invalid_request' });
  });

  test('the key carries the account: its grant is read from the accounts, and the key is named after the computer', async () => {
    const key = await keyFor(t);
    const owner = t.auth.accounts.store.accountByEmail(OWNER);
    const answer = (await (await whoami(t.base, key)).json()).result.data;
    assert.deepEqual(answer, { principal: `account:${owner.id}`, installation: false, memberships: [{ org: 'default', role: 'admin', live: false, sites: null }] });
    const audit = t.auth.accounts.store.auditLog().filter((entry) => entry.action === 'cli_key.approved');
    assert.ok(audit.length >= 1 && audit.at(-1).details.computer === 'test-host');
  });

  test('logout revokes: the key is refused afterwards', async () => {
    const key = await keyFor(t);
    const auth = { authorization: `Bearer ${key}` };
    assert.equal((await whoami(t.base, key)).status, 200);
    assert.equal((await postJson(t.base, '/api/auth/logout', {}, auth)).status, 204);
    const refused = await whoami(t.base, key);
    assert.equal(refused.status, 401);
    assert.equal(await coreCode(refused), 'TOKEN_INVALID');
    assert.equal((await postJson(t.base, '/api/auth/logout', {}, auth)).status, 204, 'logout is idempotent');
  });
});

describe('accounts behind the keys', () => {
  let t;
  before(async () => (t = await startTestApi({ setup: (accounts) => accounts.store.createAccount({ email: 'author@example.com' }) })));
  after(() => t.close());

  test('a disabled account: its keys stop at once, and it cannot approve', async () => {
    const author = t.auth.accounts.store.accountByEmail('author@example.com');
    t.auth.accounts.store.setMembership('default', author.id, { role: 'author' });
    const key = await keyFor(t, 'author@example.com');
    assert.equal((await whoami(t.base, key)).status, 200);
    const session = await signInAs(t, 'author@example.com');
    t.auth.accounts.store.disableAccount(author.id);
    assert.equal(await coreCode(await whoami(t.base, key)), 'TOKEN_INVALID');
    const started = await startSignIn(t.base);
    const page = await openApproval(t.base, session, started.user_code);
    assert.equal(page.status, 403);
    assert.match(page.page, /disabled/);
  });

  test('approved, then disabled before the key is collected: no key', async () => {
    const other = t.auth.accounts.store.createAccount({ email: 'late@example.com' });
    const started = await startSignIn(t.base);
    await decideInBrowser(t, started.user_code, { email: 'late@example.com' });
    t.auth.accounts.store.disableAccount(other.id);
    await sleep(1100);
    assert.deepEqual((await poll(t.base, started.device_code)).body, { error: 'access_denied' });
  });

  test('a removed membership counts on the next request of an existing key', async () => {
    const member = t.auth.accounts.store.createAccount({ email: 'member@example.com' });
    t.auth.accounts.store.setMembership('default', member.id, { role: 'developer' });
    const key = await keyFor(t, 'member@example.com');
    assert.equal((await (await whoami(t.base, key)).json()).result.data.memberships.length, 1);
    t.auth.accounts.store.removeMembership('default', member.id);
    assert.deepEqual((await (await whoami(t.base, key)).json()).result.data.memberships, []);
  });

  test('an e-mail without an account cannot approve: no account, nothing linked', async () => {
    // The built-in adapter makes its own user for any followed link; ours refuses it.
    const link = await t.auth.adapter.issueSignInLink('stranger@example.com', '/device');
    const response = await fetch(link, { redirect: 'manual', headers: { 'x-forwarded-for': nextAddress() } });
    const session = response.headers.getSetCookie().find((c) => c.includes('session_token='))?.split(';')[0];
    const page = await openApproval(t.base, session);
    assert.equal(page.status, 403);
    assert.match(page.page, /no account/i);
  });
});

describe('approval page', () => {
  let t;
  before(async () => (t = await startTestApi()));
  after(() => t.close());

  test('without a session it sends the browser to the adapter’s sign-in, coming back to the code page', async () => {
    const page = await openApproval(t.base, '', 'BCDF-GHJK');
    assert.equal(page.status, 303);
    assert.equal(page.location, `/auth/sign-in?returnTo=${encodeURIComponent('/device')}`);
    const signIn = await fetch(`${t.base}${page.location}`);
    assert.match(await signIn.text(), /E-mail me a sign-in link/);
  });

  test('form posts need the same origin, the page’s CSRF value and a signed-in account', async () => {
    const started = await startSignIn(t.base);
    const session = await signInAs(t);
    const { csrf, cookie } = await openApproval(t.base, session, started.user_code);
    assert.equal((await postForm(t.base, '/device/approve', { csrf, code: started.user_code }, { cookie, origin: 'https://evil.example' })).status, 403);
    assert.equal((await postForm(t.base, '/device/approve', { code: started.user_code }, { cookie })).status, 403, 'no CSRF value');
    assert.equal((await postForm(t.base, '/device/approve', { csrf: 'x'.repeat(43), code: started.user_code }, { cookie })).status, 403, 'another CSRF value');
    const csrfOnly = cookie.split('; ').find((c) => c.startsWith('foliwake_device_csrf='));
    assert.equal((await postForm(t.base, '/device/approve', { csrf, code: started.user_code }, { cookie: csrfOnly })).status, 401, 'not signed in');
    assert.deepEqual((await poll(t.base, started.device_code)).body, { error: 'authorization_pending' });
  });

  test('an expired session is no session: back to sign-in', async () => {
    const session = await signInAs(t);
    const { DatabaseSync } = await import('node:sqlite');
    const path = await import('node:path');
    const db = new DatabaseSync(path.join(t.dir, '.foliwake.config.json.auth', 'auth.sqlite'));
    db.prepare('UPDATE session SET expiresAt = ?').run(new Date(Date.now() - 60_000).toISOString());
    db.close();
    assert.equal((await openApproval(t.base, session)).status, 303);
  });

  test('guessing codes by posting approve directly hits the same limit as the page', async () => {
    const session = await signInAs(t);
    const { csrf, cookie } = await openApproval(t.base, session, (await startSignIn(t.base)).user_code);
    const statuses = [];
    for (let i = 0; i < 11; i++) statuses.push((await postForm(t.base, '/device/approve', { csrf, code: 'BCDF-GHJK' }, { cookie })).status);
    assert.deepEqual(statuses, [...Array(10).fill(404), 429]);
  });

  test('the page cannot be framed; the CSRF cookie is HttpOnly and SameSite=Strict; no CORS', async () => {
    const response = await fetch(`${t.base}/device`, { headers: { cookie: await signInAs(t) } });
    assert.match(response.headers.getSetCookie().join(), /foliwake_device_csrf=[^;]+; HttpOnly; SameSite=Strict; Path=\/(;|$)/);
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
    assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  });
});

describe('sign-in through the listener', () => {
  let t;
  before(async () => (t = await startTestApi({ setup: (accounts) => accounts.store.createAccount({ email: 'limited@example.com' }) })));
  after(() => t.close());

  const ask = (email, headers = {}) => postForm(t.base, '/auth/sign-in?returnTo=%2Fdevice', { email }, headers);

  test('the same answer for an address with an account and one without; mail only to the first', async () => {
    const known = await ask(OWNER);
    const unknown = await ask('nobody@example.com');
    assert.deepEqual([known.status, await known.text()], [unknown.status, await unknown.text()]);
    await sleep(50);
    assert.deepEqual(t.mail.sent.map((m) => m.to), [OWNER]);
  });

  test('Better Auth’s own issuance route is closed on the listener', async () => {
    const response = await postJson(t.base, '/auth/api/sign-in/magic-link', { email: OWNER, callbackURL: '/' }, { origin: t.base });
    assert.equal(response.status, 404);
  });

  test('the client address is the socket’s: a forged x-foliwake-client changes no limit', async () => {
    // The per-address limit only stops mail; the per-client one refuses, so it shows whose address counts.
    const statuses = [];
    for (let i = 0; i < 11; i++) {
      statuses.push((await ask(`p${i}@example.com`, { 'x-foliwake-client': `10.1.1.${i}` })).status);
    }
    assert.equal(statuses.at(-1), 429, statuses.join(' '));
  });
});

describe('limits and the Host rule', () => {
  let t;
  before(async () => (t = await startTestApi({ deviceFlow: { intervalS: 1, maxPending: 3 } })));
  after(() => t.close());

  test('a Host that is neither loopback nor the public origin is refused before routing', async () => {
    const { request } = await import('node:http');
    const status = await new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: t.api.port, path: '/api/rpc/whoami', headers: { host: 'rebind.example' } }, (res) => resolve(res.statusCode));
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 421);
  });

  test('starting sign-ins: at most the pending limit, then 503; per address 10 a minute, then 429', async () => {
    const statuses = [];
    for (let i = 0; i < 11; i++) statuses.push((await postJson(t.base, '/api/auth/device/code', {})).status);
    assert.deepEqual(statuses, [200, 200, 200, 503, 503, 503, 503, 503, 503, 503, 429]);
  });

  test('POST bodies must be JSON', async () => {
    const form = await fetch(`${t.base}/api/auth/device/token`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' });
    assert.equal(form.status, 415);
  });
});
