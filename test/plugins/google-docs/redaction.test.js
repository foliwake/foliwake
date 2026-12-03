// Owner rules of 2026-10-19: temporary access URLs (Google image contentUri,
// signed URLs) never leave the plugin, on success and on every error path;
// token-endpoint errors are reported only through an allow-list of codes; the
// prepared registerSecret adapter registers each runtime secret before use.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createPlugin } from './installed.js';
import {
  DOC_GUIDE, PNG, URL_HERO, URL_PHOTO,
  guideSettings, guideState, json, listAll, makeOp, makeServiceAccount, ok, openSession, para, run, validators as v,
} from './helpers.js';

const PAGE_ID = 'getting-started-guides';
const FORBIDDEN = ['googleusercontent', 'capability-PRIVATE', 'PRIVATEKEY', 'sig=', 'signed-PRIVATE'];

/** Everything an engine could store or show from one read: result, media, logs, thrown messages. */
async function readEverything(t, state, { settings = guideSettings(), nativeId = DOC_GUIDE } = {}) {
  const { session, google, sessionLogs } = await openSession({ plugin: createPlugin(), state, settings });
  t.after(() => session.close());
  const { op, logs } = makeOp(google.fetch);
  const thrown = [];
  const capture = async (promise) => {
    try {
      return await promise;
    } catch (error) {
      thrown.push(String(error?.message), String(error?.fix ?? ''));
      return null;
    }
  };
  const scan = await capture(session.beginScan({ kind: 'all' }, op));
  const listed = scan ? await capture(listAll(session, scan.scanId, op)) : null;
  const item = listed?.items.find((i) => i.nativeId === nativeId);
  const page = item ? await capture(session.readPage({ scanId: scan.scanId, nativeId, pageId: PAGE_ID, expectedRevision: item.revision }, op)) : null;
  if (page) ok(v.validatePageResult(page, { nativeId, pageId: PAGE_ID }), 'readPage');
  const media = [];
  if (page?.kind === 'ready') for (const ref of page.media) media.push(await session.readMedia({ scanId: scan.scanId, nativeId, handle: ref.handle }, op));
  const check = await capture(session.checkConnection(op));
  const dump = JSON.stringify({
    listed,
    page: page?.kind === 'ready' ? { ...page, markdown: new TextDecoder().decode(page.markdown) } : page,
    media: media.map((m) => ({ ...m, bytes: undefined })),
    check,
    logs,
    sessionLogs,
    thrown,
  });
  return { page, dump, listed, thrown };
}

function assertNoTemporaryUrl(dump, what) {
  for (const needle of FORBIDDEN) assert.ok(!dump.includes(needle), `${what}: "${needle}" must not appear`);
}

test('temporary image URLs never appear on success: opaque handles, internal names', async (t) => {
  const { page, dump } = await readEverything(t, guideState());
  assert.equal(page?.kind, 'ready');
  assertNoTemporaryUrl(dump, 'success');
  if (page?.kind !== 'ready') return;
  for (const ref of page.media) {
    assert.match(ref.handle, /^img_[0-9a-f]{20}$/);
    assert.match(ref.name, /^\.\/[A-Za-z0-9_-]+-media\/[0-9a-f]{20}\.(png|jpg)$/);
  }
});

test('temporary image URLs never appear on any image error path', async (t) => {
  const cases = {
    'failed download (404)': (s) => delete s.images[URL_HERO],
    'failed download (403)': (s) => (s.images[URL_HERO] = { bytes: PNG, status: 403 }),
    'rate limited (429)': (s) => (s.images[URL_HERO] = { bytes: PNG, status: 429 }),
    'server error (500)': (s) => (s.images[URL_HERO] = { bytes: PNG, status: 500 }),
    'oversize (declared)': (s) => (s.images[URL_HERO] = { bytes: PNG, headers: { 'content-length': String(1 << 30) } }),
    'wrong type': (s) => (s.images[URL_HERO] = { bytes: new TextEncoder().encode('<svg/>') }),
    'empty body': (s) => (s.images[URL_HERO] = { bytes: new Uint8Array(0) }),
    'network error naming the URL': (s) => (s.fail = [(req) => { if (req.url === URL_HERO) throw new Error(`connect ECONNRESET ${URL_HERO}`); }]),
    'foreign signed host': (s) => {
      const tab = s.docs[DOC_GUIDE].tabs[0].documentTab;
      tab.inlineObjects['kix.hero1'].inlineObjectProperties.embeddedObject.imageProperties.contentUri = 'https://storage.example.org/signed-PRIVATE.png?sig=abc123456';
    },
    'SOURCE_CHANGED during the image fetch': (s) => (s.onRequest = (req) => { if (req.url === URL_PHOTO) s.files[DOC_GUIDE].version = '99'; }),
  };
  for (const [name, mutate] of Object.entries(cases)) {
    const state = guideState();
    mutate(state);
    const { page, dump } = await readEverything(t, state);
    assert.equal(page?.kind, 'error', name);
    assertNoTemporaryUrl(dump, name);
  }
});

test('author content: links to temporary URLs lose the link; a pasted contentUri fails without echoing it', async (t) => {
  const linkState = guideState();
  linkState.docs[DOC_GUIDE].tabs[0].documentTab.body.content.push(para([run('download', { link: { url: URL_PHOTO } }), run(' and '), run('signed', { link: { url: 'https://cdn.example.org/f.pdf?X-Goog-Signature=abcdef0123' } }), '\n']));
  const linked = await readEverything(t, linkState);
  assert.equal(linked.page?.kind, 'ready');
  assert.match(linked.dump, /download and signed/);
  assert.match(linked.dump, /temporary Google access URL/);
  assertNoTemporaryUrl(linked.dump, 'links');
  assert.ok(!linked.dump.includes('X-Goog-Signature'));

  const pasted = guideState();
  pasted.docs[DOC_GUIDE].tabs[0].documentTab.body.content.push(para([`copy of ${URL_HERO}\n`]));
  const result = await readEverything(t, pasted);
  assert.equal(result.page?.kind === 'error' && result.page.diagnostic.code, 'SOURCE_INVALID_OUTPUT');
  assertNoTemporaryUrl(result.dump, 'pasted');
});

test('titles and tab names carrying a temporary URL are not echoed (item titles, diagnostics, exceptions)', async (t) => {
  const state = guideState();
  state.files[DOC_GUIDE].name = `Guide ${URL_PHOTO}`;
  state.docs[DOC_GUIDE].tabs.push({ tabProperties: { tabId: 't.1', title: `See ${URL_HERO}` }, documentTab: { body: { content: [para(['X\n'], 'TITLE')] } } });
  const { page, dump, listed } = await readEverything(t, state);
  assert.equal(listed?.items[0]?.title, undefined, 'the item title is omitted');
  assert.equal(page?.kind === 'error' && page.diagnostic.code, 'SOURCE_UNSUPPORTED'); // two tabs, none selected
  assert.match(dump, /temporary URL removed/);
  assertNoTemporaryUrl(dump, 'titles');
});

// ---- token endpoint

const OAUTH = { oauthClientId: 'fixture-client.apps.googleusercontent.example', oauthClientSecret: 'GOCSPX-fixture-client-secret-0002', oauthRefreshToken: '1//fixture-refresh-token-0000000000000002' };

async function tokenFailure(t, mode, answer) {
  const sa = makeServiceAccount();
  const state = guideState({ refreshToken: OAUTH.oauthRefreshToken, clientId: OAUTH.oauthClientId });
  const sent = [];
  state.fail = [(req) => {
    if (req.url !== 'https://oauth2.googleapis.com/token') return undefined;
    const form = new URLSearchParams(req.body ?? '');
    sent.push(...form.values());
    return answer(form);
  }];
  const settings = guideSettings({ auth: mode });
  const credentials = mode === 'service-account' ? { serviceAccountKey: sa.json } : OAUTH;
  const { session, google, sessionLogs } = await openSession({ plugin: createPlugin(), state, settings, credentials, sa });
  t.after(() => session.close());
  const { op, logs } = makeOp(google.fetch);
  const check = ok(v.validateConnectionResult(await session.checkConnection(op)), 'checkConnection');
  let thrown = '';
  await session.beginScan({ kind: 'all' }, op).catch((e) => (thrown = `${e.message} ${e.fix} ${e.code}`));
  return { check, thrown, dump: JSON.stringify({ check, thrown, logs, sessionLogs }), sent: sent.filter((s) => s.length >= 8), sa };
}

for (const mode of ['service-account', 'oauth-refresh-token']) {
  test(`token endpoint (${mode}): allow-listed codes are reported, never error_description or body text`, async (t) => {
    const hostile = (form) => json(400, { error: 'invalid_grant', error_description: `leak ${form.get('assertion') ?? form.get('refresh_token')} ${form.get('client_secret') ?? ''} ya29.leaked-access-token-000000`, details: 'more body text BODY-MARKER' });
    const known = await tokenFailure(t, mode, hostile);
    assert.equal(known.check.diagnostics[0]?.code, 'SOURCE_UNAUTHORIZED');
    assert.match(known.check.diagnostics[0]?.message ?? '', /\(HTTP 400, invalid_grant\)/);
    for (const secret of [...known.sent, 'ya29.leaked', 'BODY-MARKER', 'leak ']) assert.ok(!known.dump.includes(secret), `no ${secret.slice(0, 12)}…`);

    for (const [error, code] of [['access_denied', 'SOURCE_FORBIDDEN'], ['invalid_scope', 'SOURCE_FORBIDDEN'], ['invalid_client', 'SOURCE_UNAUTHORIZED'], ['unauthorized_client', 'SOURCE_UNAUTHORIZED']]) {
      const r = await tokenFailure(t, mode, () => json(400, { error, error_description: 'BODY-MARKER' }));
      assert.equal(r.check.diagnostics[0]?.code, code, error);
      assert.ok(r.check.diagnostics[0]?.message.includes(error));
      assert.ok(!r.dump.includes('BODY-MARKER'));
    }
  });

  test(`token endpoint (${mode}): unknown codes, secret-shaped codes and non-JSON bodies become a generic error`, async (t) => {
    const answers = [
      (form) => json(400, { error: String(form.get('assertion') ?? form.get('refresh_token')), error_description: 'BODY-MARKER' }),
      () => json(401, { error: 'some_new_code', error_description: 'BODY-MARKER' }),
      () => new Response('<html>BODY-MARKER</html>', { status: 400 }),
      () => json(418, { error: 'invalid_grant', error_description: 'BODY-MARKER' }),
    ];
    for (const answer of answers) {
      const r = await tokenFailure(t, mode, answer);
      const d = r.check.diagnostics[0];
      assert.ok(d && ['SOURCE_UNAUTHORIZED', 'SOURCE_UNAVAILABLE'].includes(d.code));
      assert.match(d.message, /^Google refused the (service-account assertion|refresh token) \(HTTP \d+(, invalid_grant)?\)$/);
      assert.ok(!r.dump.includes('BODY-MARKER') && !r.dump.includes('some_new_code'));
      for (const secret of r.sent) assert.ok(!r.dump.includes(secret));
    }
  });
}

// ---- prepared registerSecret adapter (not wired by default)

function recordingContext(events, { register = true, limit = Infinity } = {}) {
  const registered = new Set();
  const ctx = { sourceId: 'guides', logger: { info() {}, warn() {} } };
  if (register) {
    ctx.registerSecret = (value) => {
      if (typeof value !== 'string' || value.length < 8) throw new TypeError('too short');
      if (!registered.has(value) && registered.size >= limit) throw new RangeError('registerSecret: limit of 64 values reached');
      registered.add(value);
      events.push({ kind: 'register', value });
    };
  }
  return ctx;
}

async function engineSession(t, mode, options) {
  const sa = makeServiceAccount();
  const state = guideState({ refreshToken: OAUTH.oauthRefreshToken, clientId: OAUTH.oauthClientId });
  const { google } = await openSession({ plugin: createPlugin(), state, settings: guideSettings(), sa });
  const events = [];
  const fetch = async (url, init) => {
    events.push({ kind: 'fetch', url, auth: init?.headers?.authorization ?? null, body: init?.body ?? null });
    return google.fetch(url, init);
  };
  const ctx = { ...recordingContext(events, options), credentials: mode === 'service-account' ? { serviceAccountKey: sa.json } : OAUTH };
  const session = await createPlugin().create(guideSettings({ auth: mode }), ctx);
  t.after(() => session.close());
  return { session, events, op: makeOp(fetch).op, google };
}

for (const mode of ['service-account', 'oauth-refresh-token']) {
  test(`registerSecret adapter (${mode}): assertion before the POST, access token before its first use`, async (t) => {
    const { session, events, op } = await engineSession(t, mode, {});
    const scan = await session.beginScan({ kind: 'all' }, op);
    const { items } = await listAll(session, scan.scanId, op);
    const page = await session.readPage({ scanId: scan.scanId, nativeId: DOC_GUIDE, pageId: PAGE_ID, expectedRevision: items[0].revision }, op);
    assert.equal(page.kind, 'ready');
    const tokenPost = events.findIndex((e) => e.kind === 'fetch' && e.url === 'https://oauth2.googleapis.com/token');
    if (mode === 'service-account') {
      const assertion = new URLSearchParams(String(events[tokenPost].body)).get('assertion');
      const registeredAt = events.findIndex((e) => e.kind === 'register' && e.value === assertion);
      assert.ok(registeredAt >= 0 && registeredAt < tokenPost, 'assertion registered before the POST');
    }
    const firstUse = events.find((e) => e.kind === 'fetch' && e.auth);
    const token = String(firstUse?.auth).replace(/^Bearer /, '');
    const tokenRegistered = events.findIndex((e) => e.kind === 'register' && e.value === token);
    assert.ok(tokenRegistered > tokenPost && tokenRegistered < events.indexOf(/** @type {any} */ (firstUse)), 'token registered after parsing, before use');
  });
}

test('registerSecret adapter: an engine without registerSecret → SOURCE_UNSUPPORTED before any request', async (t) => {
  const { session, events, op } = await engineSession(t, 'service-account', { register: false });
  await assert.rejects(session.beginScan({ kind: 'all' }, op), (e) => e.code === 'SOURCE_UNSUPPORTED');
  const check = ok(v.validateConnectionResult(await session.checkConnection(op)), 'checkConnection');
  assert.equal(check.ok, false);
  assert.equal(check.diagnostics[0]?.code, 'SOURCE_UNSUPPORTED');
  assert.equal(events.filter((e) => e.kind === 'fetch').length, 0);
});

test('registerSecret adapter: the engine limit (RangeError) → SOURCE_LIMIT_EXCEEDED and the token is never used', async (t) => {
  // Limit 1: the service-account assertion fits, the access token does not.
  const { session, events, op } = await engineSession(t, 'service-account', { limit: 1 });
  await assert.rejects(session.beginScan({ kind: 'all' }, op), (e) => e.code === 'SOURCE_LIMIT_EXCEEDED' && !/ya29/.test(e.message));
  assert.equal(events.filter((e) => e.kind === 'fetch' && e.auth).length, 0, 'no request carried the unregistered token');
});

test('registerSecret is wired by default: createPlugin() registers runtime secrets, and refuses an engine without it', async (t) => {
  const events = [];
  const sa = makeServiceAccount();
  const { google } = await openSession({ plugin: createPlugin(), state: guideState(), settings: guideSettings(), sa });
  const { op } = makeOp(google.fetch);
  const wired = await createPlugin().create(guideSettings(), { ...recordingContext(events), credentials: { serviceAccountKey: sa.json } });
  t.after(() => wired.close());
  await wired.beginScan({ kind: 'all' }, op);
  assert.equal(events.filter((e) => e.kind === 'register').length, 2, 'the assertion and the access token');
  const unwired = await createPlugin().create(guideSettings(), { ...recordingContext([], { register: false }), credentials: { serviceAccountKey: sa.json } });
  t.after(() => unwired.close());
  const before = google.requests.length;
  await assert.rejects(unwired.beginScan({ kind: 'all' }, op), (e) => e.code === 'SOURCE_UNSUPPORTED');
  assert.equal(google.requests.length, before, 'no token requested without registerSecret');
});
