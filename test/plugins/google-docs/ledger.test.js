// The Google Docs connector with the engine's shared host rate ledger
// (decisions GAQ-10 … GAQ-15; the checks required before the snapshot).
// Every sync here runs through the REAL engine: coordinator, approved fetch,
// op.reportRateLimit and HostLedger (on a temporary directory), against the
// fake Google of helpers.js served over HTTPS on 127.0.0.1 under the real
// Google host names (loopback-google.js). No real Google, no real credentials.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, beforeEach, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { createPlugin } from './installed.js';
import { NO_PUBLISHED, inlineRegistry, makeSite, removeDir, tempDir } from '../../sources/helpers.js';
import { DOC_FAQ, DOC_GUIDE, DOC_MIME, FOLDER, doc, googleError, guideState, json, makeGoogle, makeServiceAccount, para } from './helpers.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from './loopback-google.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const runFile = promisify(execFile);

const SA1 = makeServiceAccount({ clientEmail: 'reader-one@foliwake-fixture.iam.gserviceaccount.com' });
const SA2 = makeServiceAccount({ clientEmail: 'reader-two@foliwake-fixture.iam.gserviceaccount.com' });
const SA3 = makeServiceAccount({ clientEmail: 'reader-three@foliwake-fixture.iam.gserviceaccount.com' });
const OAUTH = { clientId: 'fixture-client-id.apps.googleusercontent.com', clientSecret: 'GOCSPX-fixture-client-secret-value', refreshToken: '1//fixture-refresh-token-value-0123456789' };

const SETTINGS = { auth: 'service-account', folderId: FOLDER, pages: [{ documentId: DOC_GUIDE, path: '/guides/getting-started' }, { documentId: DOC_FAQ, path: '/guides/faq' }] };
const OAUTH_SETTINGS = { ...SETTINGS, auth: 'oauth-refresh-token' };

/** The fixture upstream: the guide (with two images) and a FAQ, both in the folder. */
function upstream() {
  const state = guideState({ refreshToken: OAUTH.refreshToken, clientId: OAUTH.clientId });
  state.files[DOC_FAQ] = { name: 'FAQ', mimeType: DOC_MIME, version: '5', parents: [FOLDER] };
  state.docs[DOC_FAQ] = doc(DOC_FAQ, 'FAQ', [para(['FAQ\n'], 'TITLE'), para(['Answers.\n'])]);
  return state;
}

let server;
let state;
let google;
let restore;
const dirs = [];
before(async () => {
  server = await startLoopbackGoogle((url, init) => google.fetch(url, init));
  restore = routeGoogleToLoopback({ port: server.port, ca: server.ca });
});
after(async () => {
  restore?.();
  await server?.close();
  await Promise.all(dirs.map(removeDir));
});
beforeEach(() => {
  state = upstream();
  google = makeGoogle(state, [SA1, SA2, SA3]);
});

const plugin = createPlugin();
const registry = inlineRegistry(plugin);

/** A new site with one Google Docs source; `credentials` maps credential names to env variable names. */
async function newSite({ sourceId = 'guides', credentials = { serviceAccountKey: 'GDOCS_SA_KEY' }, settings = SETTINGS } = {}) {
  const dir = await tempDir('gdocs-ledger');
  dirs.push(dir);
  return { dir, site: makeSite({ dir, sources: [{ id: sourceId, plugin: 'google-docs', owns: ['/guides'], settings, credentials }], registry }), sourceId, settings, credentials };
}
const sync = (target, ledger, env, extra = {}) => syncSource(target.site, target.sourceId, { registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: ledger, network: loopbackNetwork, env, ...extra });
async function ledgerDir() {
  const dir = await tempDir('gdocs-hosts');
  dirs.push(dir);
  return dir;
}
const hitsSince = (from, filter = () => true) => server.hits.slice(from).filter(filter);
const isApi = (h) => h.host.endsWith('.googleapis.com');

/**
 * A remaining wait reported some time after a block of `totalMs` started (at or after `since`): at
 * most the full block and at least the full block minus the wall-clock time elapsed since `since`.
 * Measured bounds, so a slow or loaded machine does not fail the assertion. The measurement must
 * take less than half the block: then any block of half the length or less (a 30 s block where 60 s is
 * expected) falls below the lower bound and fails, however slow the machine.
 */
function withinRemaining(remainingMs, totalMs, since, label = '') {
  const elapsed = Date.now() - since;
  assert.ok(elapsed < totalMs / 2, `${label} measured over ${elapsed} ms, too long to tell a block of ${totalMs} ms from one of half that`);
  assert.ok(remainingMs <= totalMs && remainingMs >= totalMs - elapsed, `${label} remaining ${remainingMs} ms, block ${totalMs} ms, ${elapsed} ms elapsed`);
}

describe('the Google Docs connector through the engine and the shared host rate ledger', () => {
  test('baseline: a sync through the approved fetch selects; requests are accounted under the google-api and google-content families', async () => {
    const ledger = new HostLedger({ dir: null });
    const target = await newSite();
    const r = await sync(target, ledger, { GDOCS_SA_KEY: SA1.json });
    assert.equal(r.status, 'selected', `${r.code}: ${r.message} ${JSON.stringify(r.diagnostics)}`);
    assert.ok(ledger.attempts.get('google-api') > 0);
    assert.equal(ledger.attempts.get('google-content'), 2, 'two image downloads');
  });
});

// ---------------------------------------------------------------- fixtures of throttling answers

const LISTING = 'https://www.googleapis.com/drive/v3/files?';
const DOCS = 'https://docs.googleapis.com/';
const on = (prefix, answer) => (req) => (req.url.startsWith(prefix) ? answer() : undefined);
/** Docs-API style quota error (google.rpc status + ErrorInfo reason). */
const exhausted = (headers = {}) => json(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: "SECRET-PROVIDER-MESSAGE Quota exceeded for quota metric 'Read requests'", details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'RATE_LIMIT_EXCEEDED', domain: 'googleapis.com' }] } }, headers);
const principalOf = (ledger, ...values) => ledger.principal(values);

describe('GAQ checks for the Google Docs connector (snapshot conditions)', () => {
  test('two sources share one ledger: an account limit the plugin reports (403 userRateLimitExceeded) binds a NEW job of another source with the same credential under another setting name; another account is not bound', async () => {
    const ledger = new HostLedger({ dir: await ledgerDir() });
    state.fail = [on(LISTING, () => googleError(403, 'userRateLimitExceeded'))];
    const first = await newSite({ sourceId: 'guides', credentials: { serviceAccountKey: 'GDOCS_SA_KEY' } });
    const blockSince = Date.now();
    const r1 = await sync(first, ledger, { GDOCS_SA_KEY: SA1.json });
    assert.equal(r1.status, 'failed');
    assert.equal(r1.code, 'SOURCE_RATE_LIMITED', r1.message);
    assert.equal(r1.retryAfterMs, 60_000, 'no Retry-After: the plugin reports and passes on the engine default backoff');
    const p1 = principalOf(ledger, SA1.json);
    const block = ledger.blocked('google-api', p1);
    assert.ok(block, 'blocked');
    withinRemaining(block.retryAfterMs, 60_000, blockSince, 'the account block');
    assert.equal(ledger.blocked('google-api', principalOf(ledger, SA2.json)), null, 'an account limit: other accounts are not blocked');

    // Another site, another source id and another environment variable name; the same key value.
    const second = await newSite({ sourceId: 'editorial', credentials: { serviceAccountKey: 'EDITORIAL_GOOGLE_KEY' } });
    const from = server.hits.length;
    const r2 = await sync(second, ledger, { EDITORIAL_GOOGLE_KEY: SA1.json });
    assert.equal(r2.code, 'SOURCE_RATE_LIMITED', r2.message);
    withinRemaining(r2.retryAfterMs, 60_000, blockSince, 'the second job');
    assert.deepEqual(hitsSince(from), [], 'the new job never reached Google (not even the token endpoint)');

    // A different account is not bound by that account's block.
    state.fail = [];
    const third = await newSite({ sourceId: 'other', credentials: { serviceAccountKey: 'OTHER_KEY' } });
    const r3 = await sync(third, ledger, { OTHER_KEY: SA2.json });
    assert.equal(r3.status, 'selected', `${r3.code}: ${r3.message}`);
    ledger.close();
  });

  test('a project-level limit (403 rateLimitExceeded) is reported host-wide: it binds a new job of ANOTHER account, with the effective wait the engine returned', async () => {
    const ledger = new HostLedger({ dir: null });
    // No Retry-After: the engine itself does not treat this 403 as throttling; only the plugin's host-scoped report blocks.
    state.fail = [on(LISTING, () => googleError(403, 'rateLimitExceeded'))];
    // The remaining wait shrinks with wall-clock time: the block of 60 s starts during r1, so at any
    // later moment it is at least 60 s minus the time elapsed since r1 started (bounds measured, not
    // assumed, so a slow machine does not fail the test).
    const started = Date.now();
    const r1 = await sync(await newSite(), ledger, { GDOCS_SA_KEY: SA1.json });
    assert.equal(r1.code, 'SOURCE_RATE_LIMITED', r1.message);
    withinRemaining(r1.retryAfterMs, 60_000, started, 'the first account');
    assert.ok(ledger.blocked('google-api', 'anon'), 'host-wide: every principal of the family');
    const from = server.hits.length;
    const r2 = await sync(await newSite({ sourceId: 'other', credentials: { serviceAccountKey: 'OTHER_KEY' } }), ledger, { OTHER_KEY: SA2.json });
    assert.equal(r2.code, 'SOURCE_RATE_LIMITED', r2.message);
    withinRemaining(r2.retryAfterMs, 60_000, started, 'the other account');
    assert.ok(r2.retryAfterMs <= r1.retryAfterMs, `the same block, shrinking: r2 ${r2.retryAfterMs} ms, r1 ${r1.retryAfterMs} ms`);
    assert.deepEqual(hitsSince(from), [], 'another account never reached Google');
  });

  test('a longer block recorded elsewhere wins: the job reports the EFFECTIVE remaining wait, not the server’s shorter one', async () => {
    const ledger = new HostLedger({ dir: null });
    // Another job recorded a 30 min account block that has not stopped a request already in flight.
    state.fail = [on(LISTING, () => {
      ledger.block('google-api', principalOf(ledger, SA1.json), 1_800_000, 'test: another job');
      return googleError(403, 'userRateLimitExceeded', { 'retry-after': '20' });
    })];
    const blockSince = Date.now();
    const r = await sync(await newSite(), ledger, { GDOCS_SA_KEY: SA1.json });
    assert.equal(r.code, 'SOURCE_RATE_LIMITED', r.message);
    withinRemaining(r.retryAfterMs, 1_800_000, blockSince, 'the effective wait');
  });

  test('identical OAuth credentials under different setting names are one principal (client id + secret + refresh token, never the access token)', async () => {
    const ledger = new HostLedger({ dir: null });
    state.fail = [on(LISTING, () => googleError(403, 'rateLimitExceeded'))];
    const a = await newSite({ settings: OAUTH_SETTINGS, credentials: { oauthClientId: 'A_ID', oauthClientSecret: 'A_SECRET', oauthRefreshToken: 'A_REFRESH' } });
    const r1 = await sync(a, ledger, { A_ID: OAUTH.clientId, A_SECRET: OAUTH.clientSecret, A_REFRESH: OAUTH.refreshToken });
    assert.equal(r1.code, 'SOURCE_RATE_LIMITED', r1.message);
    assert.ok(ledger.blocked('google-api', principalOf(ledger, OAUTH.clientId, OAUTH.clientSecret, OAUTH.refreshToken)));
    const b = await newSite({ sourceId: 'mirror', settings: OAUTH_SETTINGS, credentials: { oauthClientId: 'MIRROR_CLIENT', oauthClientSecret: 'MIRROR_SECRET', oauthRefreshToken: 'MIRROR_TOKEN' } });
    const from = server.hits.length;
    const r2 = await sync(b, ledger, { MIRROR_CLIENT: OAUTH.clientId, MIRROR_SECRET: OAUTH.clientSecret, MIRROR_TOKEN: OAUTH.refreshToken });
    assert.equal(r2.code, 'SOURCE_RATE_LIMITED', r2.message);
    assert.deepEqual(hitsSince(from), []);
  });

  test('a 429 is a host-wide block: another account is bound too; the server’s Retry-After (2 h) is kept, never shortened; image downloads (google-content) are a separate family', async () => {
    const ledger = new HostLedger({ dir: null });
    state.fail = [on(LISTING, () => exhausted({ 'retry-after': '7200' }))];
    const a = await newSite();
    const from = server.hits.length;
    const blockSince = Date.now();
    const r1 = await sync(a, ledger, { GDOCS_SA_KEY: SA1.json });
    assert.equal(r1.code, 'SOURCE_RATE_LIMITED', r1.message);
    assert.equal(r1.retryAfterMs, 7_200_000, 'the server’s 2 h, unchanged by plugin and coordinator');
    assert.equal(hitsSince(from).filter((h) => h.path.startsWith('/drive/v3/files?')).length, 1, 'a long Retry-After is not retried by the engine');
    const hostWide = ledger.blocked('google-api', 'anon');
    assert.ok(hostWide, 'host-wide: binds every principal, uncredentialed requests included');
    withinRemaining(hostWide.retryAfterMs, 7_200_000, blockSince, 'the host-wide block');
    assert.equal(ledger.blocked('google-content', 'anon'), null, 'the image host family is separate');
    const b = await newSite({ sourceId: 'other', credentials: { serviceAccountKey: 'OTHER_KEY' } });
    const from2 = server.hits.length;
    const r2 = await sync(b, ledger, { OTHER_KEY: SA2.json });
    assert.equal(r2.code, 'SOURCE_RATE_LIMITED');
    withinRemaining(r2.retryAfterMs, 7_200_000, blockSince, 'the other account');
    assert.deepEqual(hitsSince(from2), []);
  });

  test('a 429 with a short Retry-After (1 s) is retried once by the engine after the ledger wait; the retry is accounted and the sync selects', async () => {
    const ledger = new HostLedger({ dir: null });
    let once = true;
    state.fail = [on(DOCS, () => (once ? ((once = false), exhausted({ 'retry-after': '1' })) : undefined))];
    const a = await newSite();
    const from = server.hits.length;
    const r = await sync(a, ledger, { GDOCS_SA_KEY: SA1.json });
    assert.equal(r.status, 'selected', `${r.code}: ${r.message}`);
    assert.equal(hitsSince(from, (h) => h.host === 'docs.googleapis.com').length, 3, 'two documents, one of them twice (429, then the retry)');
  });

  test('readPage: a 403 rateLimitExceeded on documents.get is reported for that response; the next page is refused by the ledger without reaching Google; both errors are tied to their pages', async () => {
    const ledger = new HostLedger({ dir: null });
    state.fail = [on(DOCS, () => googleError(403, 'rateLimitExceeded'))];
    const a = await newSite();
    const from = server.hits.length;
    const blockSince = Date.now();
    const r = await sync(a, ledger, { GDOCS_SA_KEY: SA1.json });
    assert.equal(r.status, 'rejected', `${r.code}: ${r.message}`);
    const limited = r.diagnostics.filter((d) => d.code === 'SOURCE_RATE_LIMITED' && d.operation === 'readPage');
    assert.deepEqual(limited.map((d) => d.nativeId).sort(), [DOC_FAQ, DOC_GUIDE].sort(), JSON.stringify(r.diagnostics));
    assert.ok(limited.every((d) => d.retryable === true));
    assert.equal(r.code, 'SOURCE_RATE_LIMITED');
    // The job keeps the largest page retryAfterMs (the plugin's 60 s, or the ledger's remaining wait).
    withinRemaining(r.retryAfterMs, 60_000, blockSince, 'the job');
    assert.equal(hitsSince(from, (h) => h.host === 'docs.googleapis.com').length, 1, 'one documents.get; the second page never reached Google');
    const afterReport = hitsSince(from).findIndex((h) => h.host === 'docs.googleapis.com');
    assert.deepEqual(hitsSince(from).slice(afterReport + 1).filter(isApi), [], 'nothing to googleapis.com after the reported response');
  });

  test('an access-token change never resets the limit: the principal is the HMAC of the configured key, the same for every access token', async () => {
    const dir = await ledgerDir();
    let now = Date.now();
    const ledger = new HostLedger({ dir, now: () => now });
    const a = await newSite();
    const env = { GDOCS_SA_KEY: SA1.json };
    state.fail = [on(DOCS, () => googleError(403, 'userRateLimitExceeded'))];
    const r1 = await sync(a, ledger, env);
    assert.equal(r1.status, 'rejected');
    const firstToken = google.token();
    assert.equal(google.tokenCount(), 1);

    // A new job (a new session would get a new access token): still blocked, nothing sent.
    const from = server.hits.length;
    const r2 = await sync(a, ledger, env);
    assert.equal(r2.code, 'SOURCE_RATE_LIMITED');
    assert.deepEqual(hitsSince(from), []);
    assert.equal(google.tokenCount(), 1, 'no token request either: a rotated token cannot get around the block');

    // After the block: a new access token, the same principal.
    now += 61_000;
    state.fail = [];
    const r3 = await sync(a, ledger, env);
    assert.equal(r3.status, 'selected', `${r3.code}: ${r3.message}`);
    const secondToken = google.token();
    assert.notEqual(secondToken, firstToken, 'the access token rotated');
    state.fail = [on(DOCS, () => googleError(403, 'userRateLimitExceeded'))];
    const r4 = await sync(a, ledger, env);
    assert.equal(r4.status, 'rejected');
    const thirdToken = google.token();
    assert.notEqual(thirdToken, secondToken);

    const db = new DatabaseSync(path.join(dir, 'hosts.db'), { readOnly: true });
    try {
      const rows = db.prepare("SELECT principal, until_ms FROM blocks WHERE family = 'google-api'").all();
      const expected = principalOf(ledger, SA1.json);
      assert.deepEqual(rows.map((r) => r.principal), [expected], 'one principal for three access tokens');
      assert.equal(Number(rows[0].until_ms), now + 60_000, 'the block of the third token’s job, on the same key');
      for (const token of [firstToken, secondToken, thirdToken]) assert.notEqual(principalOf(ledger, token), expected);
    } finally {
      db.close();
      ledger.close();
    }
  });

  test('two processes share one ledger file: a block one process records binds the other, both ways (account block and host-wide 429)', async () => {
    const dir = await ledgerDir();
    const caFile = path.join(dir, 'test-ca.pem');
    await writeFile(caFile, server.ca);
    const child = async (target, env) => {
      const { stdout } = await runFile(process.execPath, ['--import', pathToFileURL(path.join(here, 'loopback-google.js')).href, path.join(here, 'ledger-child.js')], {
        env: { ...process.env, ...env, FOLIWAKE_TEST_GOOGLE_LOOPBACK: JSON.stringify({ port: server.port, caFile }), FOLIWAKE_TEST_GDOCS_CHILD: JSON.stringify({ siteDir: target.dir, ledgerDir: dir, sourceId: target.sourceId, settings: target.settings, credentials: target.credentials }) },
        timeout: 60_000,
      });
      return JSON.parse(stdout.trim().split('\n').at(-1));
    };
    const ledger = new HostLedger({ dir });
    try {
      // 1. This process records an account block (per-user limit); the child (same key, another setting name) is bound by it.
      state.fail = [on(LISTING, () => googleError(403, 'userRateLimitExceeded'))];
      const blockSince = Date.now();
      const r1 = await sync(await newSite(), ledger, { GDOCS_SA_KEY: SA1.json });
      assert.equal(r1.code, 'SOURCE_RATE_LIMITED', r1.message);
      const from = server.hits.length;
      const c1 = await child(await newSite({ sourceId: 'child', credentials: { serviceAccountKey: 'CHILD_KEY' } }), { CHILD_KEY: SA1.json });
      assert.equal(c1.code, 'SOURCE_RATE_LIMITED', JSON.stringify(c1));
      withinRemaining(c1.retryAfterMs, 60_000, blockSince, 'the child process');
      assert.deepEqual(hitsSince(from), [], 'the other process never reached Google');

      // 2. The child process gets a 429 (host-wide, 10 min); this process, with a third account, is bound by it.
      state.fail = [on(LISTING, () => exhausted({ 'retry-after': '600' }))];
      const childBlockSince = Date.now();
      const c2 = await child(await newSite({ sourceId: 'child2', credentials: { serviceAccountKey: 'CHILD_KEY' } }), { CHILD_KEY: SA2.json });
      assert.equal(c2.code, 'SOURCE_RATE_LIMITED', JSON.stringify(c2));
      assert.equal(c2.retryAfterMs, 600_000);
      const from2 = server.hits.length;
      const r2 = await sync(await newSite({ sourceId: 'third', credentials: { serviceAccountKey: 'THIRD_KEY' } }), ledger, { THIRD_KEY: SA3.json });
      assert.equal(r2.code, 'SOURCE_RATE_LIMITED', r2.message);
      withinRemaining(r2.retryAfterMs, 600_000, childBlockSince, 'this process');
      assert.deepEqual(hitsSince(from2), []);
    } finally {
      ledger.close();
    }
  });

  describe('cancellation while waiting for the ledger', () => {
    // The ledger's wait is observed through its `sleep` seam: the sync is cancelled
    // exactly while it waits (no timing assumptions, no real sleeping).
    function cancellingLedger(options = {}) {
      const controller = new AbortController();
      const waits = [];
      const ledger = new HostLedger({
        dir: null,
        ...options,
        sleep: (ms, signal) => {
          waits.push(ms);
          controller.abort();
          return new Promise((_, reject) => {
            const fail = () => reject(new Error('cancelled while waiting'));
            if (signal.aborted) fail();
            else signal.addEventListener('abort', fail, { once: true });
          });
        },
      });
      return { ledger, controller, waits };
    }

    test('engine-detected 429 (Retry-After 1 s): the inline retry waits in the ledger; cancelling there ends the sync with SOURCE_CANCELLED and the retry never goes out', async () => {
      const { ledger, controller, waits } = cancellingLedger();
      state.fail = [on(DOCS, () => exhausted({ 'retry-after': '1' }))];
      const from = server.hits.length;
      const r = await sync(await newSite(), ledger, { GDOCS_SA_KEY: SA1.json }, { signal: controller.signal });
      assert.equal(r.status, 'cancelled', `${r.code}: ${r.message}`);
      assert.equal(r.code, 'SOURCE_CANCELLED');
      assert.equal(waits.length, 1);
      assert.ok(waits[0] > 0 && waits[0] <= 1000, String(waits[0]));
      assert.equal(hitsSince(from, (h) => h.host === 'docs.googleapis.com').length, 1, 'only the throttled request');
    });

    test('plugin-reported throttling (403 userRateLimitExceeded, Retry-After 2 s): the next page waits in the ledger; cancelling there ends the sync with SOURCE_CANCELLED, nothing more is sent', async () => {
      const dir = await ledgerDir();
      const { ledger, controller, waits } = cancellingLedger({ dir });
      state.fail = [on(DOCS, () => googleError(403, 'userRateLimitExceeded', { 'retry-after': '2' }))];
      const from = server.hits.length;
      const r = await sync(await newSite(), ledger, { GDOCS_SA_KEY: SA1.json }, { signal: controller.signal });
      assert.equal(r.status, 'cancelled', `${r.code}: ${r.message}`);
      assert.equal(r.code, 'SOURCE_CANCELLED');
      assert.equal(waits.length, 1);
      assert.ok(waits[0] > 0 && waits[0] <= 2000, String(waits[0]));
      const docsAt = hitsSince(from).findIndex((h) => h.host === 'docs.googleapis.com');
      assert.ok(docsAt >= 0);
      assert.deepEqual(hitsSince(from).slice(docsAt + 1).filter(isApi), [], 'nothing to googleapis.com after the throttled response');
      const db = new DatabaseSync(path.join(dir, 'hosts.db'), { readOnly: true });
      try {
        const rows = db.prepare("SELECT principal, reason FROM blocks WHERE family = 'google-api' ORDER BY principal").all().map((row) => ({ ...row }));
        assert.deepEqual(rows, [
          { principal: '*', reason: 'HTTP 403' },
          { principal: principalOf(ledger, SA1.json), reason: 'reported by the plugin' },
        ]);
      } finally {
        db.close();
        ledger.close();
      }
    });
  });

  test('stored ledger data: no credential, access token, assertion, URL path or response body — only families, HMAC principals, times and fixed reasons', async () => {
    const dir = await ledgerDir();
    let now = Date.now();
    const ledger = new HostLedger({ dir, now: () => now });
    const issued = new Set();
    const tokensOf = () => google.tokens().forEach((t) => issued.add(t));
    try {
      // 1. Service account: an account block reported from readPage (403 userRateLimitExceeded).
      state.fail = [on(DOCS, () => googleError(403, 'userRateLimitExceeded'))];
      assert.equal((await sync(await newSite(), ledger, { GDOCS_SA_KEY: SA1.json })).code, 'SOURCE_RATE_LIMITED');
      tokensOf();
      // 2. Another account: a host-wide 429 on the listing.
      now += 61_000;
      state.fail = [on(LISTING, () => exhausted({ 'retry-after': '5' }))];
      assert.equal((await sync(await newSite({ sourceId: 'second', credentials: { serviceAccountKey: 'SECOND_KEY' } }), ledger, { SECOND_KEY: SA2.json })).code, 'SOURCE_RATE_LIMITED');
      tokensOf();
      // 3. OAuth: the token endpoint answers 429 (a POST: never retried by the engine); the plugin reports it for that response.
      now += 6_000;
      state.fail = [on('https://oauth2.googleapis.com/token', () => json(429, { error: 'rate_limit_exceeded', error_description: 'SECRET-PROVIDER-MESSAGE' }, { 'retry-after': '30' }))];
      const oauth = await newSite({ sourceId: 'oauth', settings: OAUTH_SETTINGS, credentials: { oauthClientId: 'C_ID', oauthClientSecret: 'C_SECRET', oauthRefreshToken: 'C_REFRESH' } });
      const r3 = await sync(oauth, ledger, { C_ID: OAUTH.clientId, C_SECRET: OAUTH.clientSecret, C_REFRESH: OAUTH.refreshToken });
      assert.equal(r3.code, 'SOURCE_RATE_LIMITED');
      assert.equal(r3.retryAfterMs, 30_000);
      assert.ok(ledger.blocked('google-api', principalOf(ledger, OAUTH.clientId, OAUTH.clientSecret, OAUTH.refreshToken)));
      // 4. A third account: an image download answers 429 (google-content, anonymous: no credential is sent there).
      now += 31_000;
      state.fail = [on('https://lh7-rt.googleusercontent.com/', () => new Response('busy SECRET-PROVIDER-MESSAGE', { status: 429, headers: { 'retry-after': '3' } }))];
      const r4 = await sync(await newSite({ sourceId: 'third', credentials: { serviceAccountKey: 'THIRD_KEY' } }), ledger, { THIRD_KEY: SA3.json });
      assert.equal(r4.code, 'SOURCE_RATE_LIMITED', r4.message);
      assert.ok(ledger.blocked('google-content', 'anon'));
      assert.equal(ledger.blocked('google-api', principalOf(ledger, SA3.json)), null, 'an image limit does not block the API');
      tokensOf();
    } finally {
      ledger.close();
    }
    const secrets = [
      SA1.json, SA2.json, SA3.json, SA1.key.private_key, SA2.key.private_key, SA1.key.client_email, SA2.key.client_email, SA3.key.client_email, SA1.key.private_key_id,
      ...SA1.key.private_key.split('\n').filter((l) => l.length >= 40 && !l.startsWith('-----')),
      OAUTH.clientId, OAUTH.clientSecret, OAUTH.refreshToken,
      ...issued, 'ya29.', 'eyJhbGciOiJSUzI1NiIs',
      'SECRET-PROVIDER-MESSAGE', 'provider detail', 'userRateLimitExceeded', 'RATE_LIMIT_EXCEEDED', 'RESOURCE_EXHAUSTED', 'Quota exceeded', 'rate_limit_exceeded', 'busy',
      DOC_GUIDE, DOC_FAQ, FOLDER, '/drive/v3', '/v1/documents', 'googleapis.com', 'googleusercontent', 'lh7-rt', 'https://',
    ];
    assert.ok(issued.size >= 2, 'access tokens were issued');
    const files = (await readdir(dir)).filter((f) => f.startsWith('hosts.db'));
    assert.ok(files.includes('hosts.db'));
    for (const file of files) {
      const raw = await readFile(path.join(dir, file));
      for (const secret of secrets) assert.equal(raw.includes(Buffer.from(secret)), false, `${file} must not contain ${secret.slice(0, 24)}…`);
    }
    const db = new DatabaseSync(path.join(dir, 'hosts.db'), { readOnly: true });
    try {
      const blocks = db.prepare('SELECT * FROM blocks').all();
      assert.deepEqual(blocks.map((b) => `${b.family} ${b.principal === '*' || b.principal === 'anon' ? b.principal : 'p'}`).sort(), ['google-api *', 'google-api p', 'google-content *'], JSON.stringify(blocks));
      for (const row of blocks) {
        assert.match(row.family, /^google-(api|content)$/);
        assert.match(row.principal, /^(\*|anon|p_[0-9a-f]{32})$/);
        assert.match(row.reason, /^(HTTP \d{3}|reported by the plugin)$/);
      }
      const all = JSON.stringify(['blocks', 'windows', 'buckets', 'slots'].map((t) => db.prepare(`SELECT * FROM ${t}`).all()));
      for (const secret of secrets) assert.equal(all.includes(secret), false, `stored rows must not contain ${secret.slice(0, 24)}…`);
    } finally {
      db.close();
    }
  });
});
