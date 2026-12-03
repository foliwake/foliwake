// Drupal editor integration, engine units: actor assertion, connections file,
// command store (idempotency, reservation, leases, association), freshness
// proof parsing and the §6 comparison. No store, no network.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { signAssertion, verifyAssertion } from '../../dist/integration/assertion.js';
import { IntegrationConfigError, connectionSecrets, parseIntegrationConfig } from '../../dist/integration/config.js';
import { FreshnessError, assertFresh, parseProof } from '../../dist/integration/freshness.js';
import { IdempotencyConflict, openIntegrationStore } from '../../dist/integration/store.js';

const dirs = [];
after(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});
async function tempStore() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-integration-unit-'));
  dirs.push(dir);
  return openIntegrationStore(path.join(dir, 'integration.db'));
}

const TOKEN = 'unit-test-service-token-0123456789abcdef';
const A = { uuid: '11111111-1111-4111-8111-111111111111', lang: 'en' };
const B = { uuid: '22222222-2222-4222-8222-222222222222', lang: 'en' };
const NOW = Date.parse('2026-10-23T10:00:00Z');
const IAT = Math.floor(NOW / 1000);

test('assertion: binds connection, kind, user, pages (order-free) and iat; max age and future skew', () => {
  const assertion = signAssertion(TOKEN, 'ultra', 'update-preview', '7', [A, B], IAT);
  const base = { token: TOKEN, connectionId: 'ultra', kind: 'update-preview', uid: '7', pages: [B, A], iat: IAT, assertion, maxAgeSeconds: 60, nowMs: NOW };
  assert.equal(verifyAssertion(base), null, 'page order does not matter');
  assert.equal(verifyAssertion({ ...base, connectionId: 'other' }), 'ASSERTION_INVALID');
  assert.equal(verifyAssertion({ ...base, kind: 'publish-reviewed' }), 'ASSERTION_INVALID');
  assert.equal(verifyAssertion({ ...base, uid: '8' }), 'ASSERTION_INVALID');
  assert.equal(verifyAssertion({ ...base, pages: [A] }), 'ASSERTION_INVALID');
  assert.equal(verifyAssertion({ ...base, related: ['list-x'] }), 'ASSERTION_INVALID', 'a related page must be signed too');
  assert.equal(verifyAssertion({ ...base, token: `${TOKEN}x` }), 'ASSERTION_INVALID');
  assert.equal(verifyAssertion({ ...base, assertion: 'not-hex' }), 'ASSERTION_INVALID');
  assert.equal(verifyAssertion({ ...base, nowMs: NOW + 61_000 }), 'ASSERTION_EXPIRED');
  assert.equal(verifyAssertion({ ...base, nowMs: NOW - 31_000 }), 'ASSERTION_EXPIRED', 'iat too far in the future');
  const withRelated = signAssertion(TOKEN, 'ultra', 'publish-reviewed', '7', [A], IAT, ['list-x']);
  assert.equal(verifyAssertion({ ...base, kind: 'publish-reviewed', pages: [A], related: ['list-x'], assertion: withRelated }), null);
});

test('connections file: env variable NAMES only; defaults are the provisional D13/D14 values', () => {
  const raw = {
    version: 1,
    connections: [{ id: 'ultra', site: 'a', sourceId: 'drupal', languages: ['en'], serviceTokenEnv: 'SVC_TOKEN', freshness: { baseUrl: 'http://127.0.0.1:8890/', tokenEnv: 'FRESH_TOKEN' }, review: { basicUserEnv: 'REV_USER', basicPasswordEnv: 'REV_PASS' } }],
  };
  const config = parseIntegrationConfig(raw, 'x.json');
  const c = config.connections[0];
  assert.equal(c.receiptTtlSeconds, 1800);
  assert.equal(c.assertionMaxAgeSeconds, 60);
  assert.equal(c.precommitTimeoutMs, 30000);
  assert.equal(c.freshness.baseUrl, 'http://127.0.0.1:8890');
  assert.equal(c.drupalOrigin, 'http://127.0.0.1:8890');
  assert.equal(config.server.host, '127.0.0.1');
  assert.throws(() => parseIntegrationConfig({ ...raw, connections: [{ ...raw.connections[0], serviceTokenEnv: 'sk-live-secret value' }] }, 'x.json'), IntegrationConfigError);
  assert.throws(() => parseIntegrationConfig({ ...raw, connections: [{ ...raw.connections[0], freshness: { baseUrl: 'http://user:pw@host', tokenEnv: 'F' } }] }, 'x.json'), /user information/);
  // Secrets: a missing or short service token is refused by name, the value never appears.
  assert.throws(() => connectionSecrets(c, { SVC_TOKEN: 'short', FRESH_TOKEN: 'f', REV_USER: 'u', REV_PASS: 'p' }), (e) => /SVC_TOKEN/.test(e.message) && !e.message.includes('short'));
  assert.deepEqual(connectionSecrets(c, { SVC_TOKEN: TOKEN, FRESH_TOKEN: 'f', REV_USER: 'u', REV_PASS: 'p' }).serviceToken, TOKEN);
});

test('store: same key + same hash → same command; different hash → IdempotencyConflict', async () => {
  const store = await tempStore();
  const now = new Date(NOW);
  const req = { connectionId: 'ultra', kind: 'update-preview', idempotencyKey: 'k1', requestHash: 'h1', actor: { uid: '7', name: 'ed' }, pages: [A] };
  const first = store.insertCommand(req, now);
  assert.equal(first.created, true);
  const again = store.insertCommand(req, now);
  assert.equal(again.created, false);
  assert.equal(again.command.commandId, first.command.commandId);
  assert.throws(() => store.insertCommand({ ...req, requestHash: 'h2' }, now), IdempotencyConflict);
  // Another connection may use the same key.
  assert.equal(store.insertCommand({ ...req, connectionId: 'other' }, now).created, true);
  store.close();
});

test('store: a review record is reserved to one live publish; a proven non-commit frees it', async () => {
  const store = await tempStore();
  const now = new Date(NOW);
  const req = { connectionId: 'ultra', kind: 'publish-reviewed', idempotencyKey: 'p1', requestHash: 'h', actor: { uid: '7', name: 'ed' }, pages: [A], reviewRecordId: 'rr_x' };
  const first = store.insertCommand(req, now).command;
  const dup = store.insertCommand({ ...req, idempotencyKey: 'p2', requestHash: 'h2' }, now);
  assert.equal(dup.created, false, 'another key for the same record returns that command');
  assert.equal(dup.command.commandId, first.commandId);
  store.update(first.commandId, { state: 'precommit-rejected' }, now);
  assert.equal(store.insertCommand({ ...req, idempotencyKey: 'p3', requestHash: 'h3' }, now).created, true, 'a retry against the same pins');
  store.close();
});

test('store: one leased command per connection; an expired lease is claimable again; association is write-once', async () => {
  const store = await tempStore();
  const now = new Date(NOW);
  const a = store.insertCommand({ connectionId: 'ultra', kind: 'update-preview', idempotencyKey: 'a', requestHash: 'a', actor: { uid: '1', name: 'x' }, pages: [A] }, now).command;
  store.insertCommand({ connectionId: 'ultra', kind: 'update-preview', idempotencyKey: 'b', requestHash: 'b', actor: { uid: '1', name: 'x' }, pages: [B] }, now);
  const claimed = store.claim('ultra', 'w1', 1000, NOW);
  assert.equal(claimed.commandId, a.commandId);
  assert.equal(store.claim('ultra', 'w2', 1000, NOW + 10), null, 'one at a time per connection');
  const resumed = store.claim('ultra', 'w2', 1000, NOW + 1001);
  assert.equal(resumed.commandId, a.commandId, 'expired lease → resumed by another worker');
  assert.equal(resumed.attempt, 2);
  store.associateIntent(a.commandId, 'op_1', now);
  store.associateIntent(a.commandId, 'op_1', now);
  assert.throws(() => store.associateIntent(a.commandId, 'op_2', now), /already associated/);
  store.close();
});

test('store: commands created in the same millisecond are claimed in submission order', async () => {
  const store = await tempStore();
  const now = new Date(NOW);
  const ids = [];
  for (let i = 0; i < 20; i++) {
    ids.push(store.insertCommand({ connectionId: 'ultra', kind: 'update-preview', idempotencyKey: `k${i}`, requestHash: `h${i}`, actor: { uid: '1', name: 'x' }, pages: [A] }, now).command.commandId);
  }
  const claimed = [];
  for (let i = 0; i < 20; i++) {
    const row = store.claim('ultra', 'w1', 1000, NOW);
    claimed.push(row.commandId);
    store.update(row.commandId, { state: 'failed' }, now);
  }
  assert.deepEqual(claimed, ids);
  store.close();
});

const proof = (over = {}) => ({ protocol: 'foliwake-freshness/1', uuid: A.uuid, langcode: 'en', nid: 12, eligible: true, default_revision: 41, latest_revision: 41, pending_draft: false, digest: `sha256:${'a'.repeat(64)}`, inputs: { node: { nid: 12, vid: 41, langcode: 'en', status: true, alias: '/articles/a' }, links: [], media: [] }, observed_at: '2026-10-23T10:00:00Z', ...over });

test('freshness: §6 comparison codes; malformed answers are CANNOT_VERIFY', () => {
  const p2 = parseProof(proof(), A);
  assert.doesNotThrow(() => assertFresh(p2, parseProof(proof({ observed_at: 'later' }), A)));
  const code = (over) => {
    try {
      assertFresh(p2, parseProof(proof(over), A));
      return null;
    } catch (error) {
      assert.ok(error instanceof FreshnessError);
      return error.code;
    }
  };
  assert.equal(code({ latest_revision: 42, pending_draft: true }), 'PENDING_DRAFT');
  assert.equal(code({ latest_revision: 42, default_revision: 42, inputs: { node: { nid: 12, vid: 42, langcode: 'en', status: true, alias: '/articles/a' }, links: [], media: [] } }), 'SOURCE_CHANGED');
  assert.equal(code({ digest: `sha256:${'b'.repeat(64)}` }), 'SOURCE_CHANGED', 'same revision, other bytes');
  assert.equal(code({ eligible: false, digest: null }), 'SOURCE_CHANGED');
  // §1: an eligible proof needs structured inputs whose node vid is the default revision.
  for (const bad of [{ protocol: 'x' }, { uuid: B.uuid }, { digest: 'md5:1' }, { latest_revision: '41' }, { inputs: undefined }, { inputs: { node: { nid: 12, vid: 40, langcode: 'en', status: true, alias: null }, links: [], media: [] } }, { inputs: { node: { nid: 12, vid: 41, langcode: 'en', status: true, alias: null }, links: [], media: [{ sha256: 'x' }] } }]) {
    assert.throws(() => parseProof(proof(bad), A), (e) => e.code === 'CANNOT_VERIFY');
  }
});
