// Approving a device sign-in takes the person typing the code their own terminal shows. A link that carries
// the code (sent by whoever started the sign-in) must not be one click from a key: the page it opens offers
// nothing that approves, and the approval page shows where and when the sign-in was started.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { OWNER, poll, postForm, postJson, signInAs, sleep, startTestApi } from './helpers.js';

const ATTACKER_ADDRESS = '203.0.113.7';
const INSTALLATION_ADMIN = 'root@example.com';

/** A sign-in started from `address`, naming itself as the owner's laptop. */
async function startFrom(base, address) {
  const response = await postJson(
    base,
    '/api/auth/device/code',
    { client: 'foliwake-cli/9.9.9', host: 'owner-laptop' },
    { 'x-forwarded-for': address },
  );
  assert.equal(response.status, 200);
  return response.json();
}

/** Opens `link` in a signed-in browser. The page and the cookies a form on it would post with. */
async function open(link, session) {
  const response = await fetch(link, { headers: { cookie: session }, redirect: 'manual' });
  const csrfCookie = response.headers
    .getSetCookie()
    .find((c) => c.startsWith('foliwake_device_csrf='))
    ?.split(';')[0];
  const cookie = [session, csrfCookie].filter(Boolean).join('; ');
  return { status: response.status, page: await response.text(), cookie, location: response.headers.get('location') };
}

const hiddenValue = (form, name) => new RegExp(`name="${name}" value="([^"]*)"`).exec(form)?.[1];

/** The one click: the page's Approve form posted as it is. Null when the page has no Approve form. */
async function clickApprove(base, { page, cookie }) {
  const form = /<form method="post" action="\/device\/approve">.*?<\/form>/s.exec(page)?.[0];
  if (!form) return null;
  const fields = { csrf: hiddenValue(form, 'csrf'), code: hiddenValue(form, 'code') };
  return (await postForm(base, '/device/approve', fields, { cookie })).status;
}

/** What the person does: open the page, type the code from the terminal, see the request. */
async function typeCode(base, session, code) {
  const entry = await open(`${base}/device`, session);
  const csrf = /name="csrf" value="([^"]+)"/.exec(entry.page)?.[1];
  assert.ok(csrf, `the code page has a form: ${entry.page}`);
  const response = await postForm(base, '/device', { csrf, code }, { cookie: entry.cookie });
  return { status: response.status, page: await response.text(), cookie: entry.cookie };
}

describe('device approval from a link', () => {
  let t;
  before(async () => (t = await startTestApi()));
  after(() => t.close());

  test('the link the server hands out carries no code', async () => {
    const started = await startFrom(t.base, ATTACKER_ADDRESS);
    assert.equal(started.verification_uri, `${t.base}/device`);
    assert.equal(started.verification_uri_complete, started.verification_uri);
  });

  test('a link with the code (any spelling) offers nothing that approves; the sign-in stays pending', async () => {
    const started = await startFrom(t.base, ATTACKER_ADDRESS);
    const session = await signInAs(t);
    const code = started.user_code;
    const spellings = [code, code.toLowerCase(), code.replace('-', ''), ` ${code} `];
    for (const spelling of spellings) {
      const opened = await open(`${t.base}/device?code=${encodeURIComponent(spelling)}`, session);
      assert.equal(opened.status, 200);
      assert.equal(await clickApprove(t.base, opened), null, `no Approve button for ${spelling}`);
      assert.doesNotMatch(opened.page, new RegExp(code), `the page does not show or prefill ${spelling}`);
      assert.match(opened.page, /type the code/i);
    }
    assert.deepEqual((await poll(t.base, started.device_code)).body, { error: 'authorization_pending' });
  });

  test('signing in from a link comes back to the empty code page, not to the code', async () => {
    const started = await startFrom(t.base, ATTACKER_ADDRESS);
    const opened = await open(`${t.base}/device?code=${started.user_code}`, '');
    assert.equal(opened.status, 303);
    assert.equal(opened.location, `/auth/sign-in?returnTo=${encodeURIComponent('/device')}`);
  });

  test('typing the code is a same-origin form post with the page’s CSRF value', async () => {
    const started = await startFrom(t.base, ATTACKER_ADDRESS);
    const session = await signInAs(t);
    const entry = await open(`${t.base}/device`, session);
    const csrf = /name="csrf" value="([^"]+)"/.exec(entry.page)?.[1];
    const fields = { csrf, code: started.user_code };
    const crossSite = await postForm(t.base, '/device', fields, {
      cookie: entry.cookie,
      origin: 'https://evil.example',
    });
    assert.equal(crossSite.status, 403);
    const noCsrf = await postForm(t.base, '/device', { code: started.user_code }, { cookie: entry.cookie });
    assert.equal(noCsrf.status, 403);
  });
});

describe('device approval by typing the code', () => {
  let t;
  before(async () => (t = await startTestApi()));
  after(() => t.close());

  test('the page shows the address and time the sign-in came from; the labels are the device’s own', async () => {
    const before = Date.now();
    const started = await startFrom(t.base, ATTACKER_ADDRESS);
    const typed = await typeCode(t.base, await signInAs(t), started.user_code);
    assert.equal(typed.status, 200, typed.page);
    assert.match(typed.page, new RegExp(`Started from: <strong>${ATTACKER_ADDRESS.replaceAll('.', '\\.')}</strong>`));
    const minute = new Date(before).toISOString().slice(0, 16).replace('T', ' ');
    assert.match(typed.page, new RegExp(`${minute}( |:)`), 'the start time, in UTC');
    assert.match(typed.page, /reported by the device/i);
    assert.match(typed.page, /owner-laptop/);
  });

  test('the normal flow: the CLI starts, the person types the code and approves, the CLI gets its key', async () => {
    const started = await startFrom(t.base, '198.51.100.4');
    const typed = await typeCode(t.base, await signInAs(t), started.user_code.toLowerCase());
    assert.equal(await clickApprove(t.base, typed), 200);
    await sleep(1100);
    const issued = await poll(t.base, started.device_code);
    assert.match(issued.body.access_token ?? '', /^fwk_/, JSON.stringify(issued.body));
    assert.equal(issued.body.account_email, OWNER);
  });

  test('a wrong typed code: the code page again, with the error', async () => {
    const typed = await typeCode(t.base, await signInAs(t), 'BCDF-GHJK');
    assert.equal(typed.status, 404);
    assert.match(typed.page, /not waiting for approval/);
    assert.equal(await clickApprove(t.base, typed), null);
  });
});

describe('keys of installation accounts', () => {
  let t;
  const setup = (accounts) => accounts.store.createAccount({ email: INSTALLATION_ADMIN, installationAdmin: true });
  before(async () => (t = await startTestApi({ deviceFlow: { intervalS: 1, installationIdleMs: 2_000 }, setup })));
  after(() => t.close());

  const whoami = (key) => fetch(`${t.base}/api/rpc/whoami`, { headers: { authorization: `Bearer ${key}` } });

  async function keyOf(email) {
    const started = await startFrom(t.base, '198.51.100.9');
    const typed = await typeCode(t.base, await signInAs(t, email), started.user_code);
    assert.equal(await clickApprove(t.base, typed), 200);
    await sleep(1100);
    return (await poll(t.base, started.device_code)).body;
  }

  test('by default 30 days after the last use; other CLI keys 90', async () => {
    const { DEFAULT_DEVICE_FLOW } = await import('../../dist/http/device-flow.js');
    assert.equal(DEFAULT_DEVICE_FLOW.installationIdleMs, 30 * 24 * 60 * 60 * 1000);
    assert.equal(DEFAULT_DEVICE_FLOW.tokenIdleMs, 90 * 24 * 60 * 60 * 1000);
  });

  test('a key of an installation account lapses after its shorter idle time; a member’s does not', async () => {
    const root = await keyOf(INSTALLATION_ADMIN);
    assert.equal(root.expires_in, 2);
    const member = await keyOf(OWNER);
    assert.equal(member.expires_in, 90 * 24 * 60 * 60);
    assert.equal((await whoami(root.access_token)).status, 200);
    await sleep(2_100);
    assert.equal((await whoami(root.access_token)).status, 401);
    assert.equal((await whoami(member.access_token)).status, 200);
  });
});
