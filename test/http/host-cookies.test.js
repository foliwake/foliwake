// On an https server the sign-in cookies are __Host- cookies: Secure, Path=/, no Domain. A page on a
// sibling host (a site at x.live.<domain>) can set a cookie for the whole domain, but never one of
// these names, so it can neither plant a session (login CSRF) nor a CSRF value of its own.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { OWNER, nextAddress, postForm, startTestApi } from './helpers.js';

const PUBLIC = 'https://foliwake.example.test';
let t;
let base; // the listener itself: the public name does not resolve here
before(async () => {
  t = await startTestApi({ publicOrigin: PUBLIC });
  base = `http://127.0.0.1:${t.api.port}`;
});
after(() => t?.close());

/** Follows a printed sign-in link on the listener; the Set-Cookie line of the session. */
async function sessionCookieLine() {
  const link = new URL(await t.auth.adapter.issueSignInLink(OWNER, '/device'));
  const response = await fetch(`${base}${link.pathname}${link.search}`, {
    redirect: 'manual',
    headers: { 'x-forwarded-for': nextAddress() },
  });
  assert.equal(response.status, 302);
  return response.headers.getSetCookie().find((line) => line.includes('session_token='));
}

const signedIn = async (cookie) =>
  (await t.auth.adapter.identify(new Request(`${PUBLIC}/device`, { headers: { cookie } }))) !== null;

test('the session cookie is __Host-; the same session under a name a sibling can set signs nobody in', async () => {
  const line = await sessionCookieLine();
  assert.match(line, /^__Host-better-auth\.session_token=[^;]+;/);
  assert.match(line, /; Secure/i);
  assert.match(line, /; Path=\/(;|$)/i);
  assert.doesNotMatch(line, /Domain=/i);
  const value = line.split(';')[0].split('=').slice(1).join('=');
  assert.equal(await signedIn(`__Host-better-auth.session_token=${value}`), true);
  assert.equal(await signedIn(`better-auth.session_token=${value}`), false);
  assert.equal(await signedIn(`__Secure-better-auth.session_token=${value}`), false);
});

test('the device CSRF cookie is __Host-; a planted plain-name value does not pass the form check', async () => {
  const session = (await sessionCookieLine()).split(';')[0];
  const page = await fetch(`${base}/device`, { headers: { cookie: session } });
  assert.equal(page.status, 200);
  const line = page.headers.getSetCookie().find((c) => c.includes('foliwake_device_csrf='));
  assert.match(line, /^__Host-foliwake_device_csrf=[^;]+; HttpOnly; SameSite=Strict; Path=\/; Secure$/);
  const planted = 'p'.repeat(43);
  const forged = await postForm(
    base,
    '/device',
    { csrf: planted, code: 'BCDF-GHJK' },
    { origin: PUBLIC, cookie: `${session}; foliwake_device_csrf=${planted}` },
  );
  assert.equal(forged.status, 403, 'a value a sibling host chose is not this page’s');
  const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())[1];
  const own = `${session}; ${line.split(';')[0]}`;
  const typed = await postForm(base, '/device', { csrf, code: 'BCDF-GHJK' }, { origin: PUBLIC, cookie: own });
  assert.notEqual(typed.status, 403, 'the page’s own value passes');
});
