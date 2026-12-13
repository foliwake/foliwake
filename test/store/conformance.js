// C1–C5 conformance suite (releases contract §9), shared by every store
// implementation. `ctx()` returns {store, secondClient} once the suite's
// `before` hook has run; `secondClient` is an independent instance over the
// same backing data (for C5).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkStoreCapabilities } from '../../dist/store/index.js';
import { N, countStatuses, rand } from './helpers.js';

export function defineConformance(ctx, { prefix = 'conformance/' } = {}) {
  let n = 0;
  const key = (name) => `${prefix}${process.pid}-${Date.now()}-${++n}/${name}`;

  test('C1 create-only: second PUT gets exists and the object is unchanged', async () => {
    const { store, secondClient } = ctx();
    const k = key('immutable.json');
    const a = rand('a');
    const first = await store.putCreateOnly(k, a, 'application/json');
    assert.equal(first.status, 'created');
    assert.equal(typeof first.token, 'string');
    const second = await store.putCreateOnly(k, rand('b'), 'application/json');
    assert.deepEqual(second, { status: 'exists' });
    const got = await secondClient.get(k);
    assert.equal(got.status, 'ok');
    assert.ok(got.body.equals(a), 'object unchanged after rejected create-only PUT');
    assert.equal(got.token, first.token);
    assert.equal(got.contentType, 'application/json');
  });

  test(`C1 create-only: ${N} concurrent PUTs produce exactly one created`, async () => {
    const { store, secondClient } = ctx();
    const k = key('race-create');
    const bodies = Array.from({ length: N }, (_, i) => rand(`c${i}`));
    const results = await Promise.allSettled(bodies.map((b) => store.putCreateOnly(k, b)));
    const counts = countStatuses(results);
    assert.deepEqual(counts, { created: 1, exists: N - 1 }, JSON.stringify(counts));
    const winner = bodies[results.findIndex((r) => r.value?.status === 'created')];
    const got = await secondClient.get(k);
    assert.ok(got.body.equals(winner), 'stored bytes are the winner\'s bytes');
  });

  test('C2 CAS: current token → ok with new token; stale token → precondition_failed, unchanged', async () => {
    const { store, secondClient } = ctx();
    const k = key('pointer.json');
    const v1 = rand('v1');
    const { token: t1 } = await store.putCreateOnly(k, v1, 'application/json');
    const v2 = rand('v2');
    const ok = await store.putIfMatch(k, v2, t1, 'application/json');
    assert.equal(ok.status, 'ok');
    assert.notEqual(ok.token, t1, 'new token for new bytes');
    const stale = await store.putIfMatch(k, rand('v3'), t1, 'application/json');
    assert.deepEqual(stale, { status: 'precondition_failed' });
    const got = await secondClient.get(k);
    assert.ok(got.body.equals(v2));
    assert.equal(got.token, ok.token);
  });

  test(`C2 CAS: ${N} concurrent PUTs with the same token produce exactly one ok`, async () => {
    const { store, secondClient } = ctx();
    const k = key('race-cas.json');
    const { token } = await store.putCreateOnly(k, rand('base'), 'application/json');
    const bodies = Array.from({ length: N }, (_, i) => rand(`w${i}`));
    const results = await Promise.allSettled(bodies.map((b) => store.putIfMatch(k, b, token, 'application/json')));
    const counts = countStatuses(results);
    assert.deepEqual(counts, { ok: 1, precondition_failed: N - 1 }, JSON.stringify(counts));
    const index = results.findIndex((r) => r.value?.status === 'ok');
    const got = await secondClient.get(k);
    assert.ok(got.body.equals(bodies[index]));
    assert.equal(got.token, results[index].value.token);
  });

  test('C2 CAS with the token from GET on a compressible pointer body (strong token)', async () => {
    // A compressed response can carry a weak ETag (W/"…") that never matches
    // If-Match; Cloudflare R2 did this for realistic refs/live.json bodies.
    const { store, secondClient } = ctx();
    const k = key('live-like.json');
    const body = (gen) => Buffer.from(JSON.stringify({ schema: 'site-ref/1', generation: gen, padding: 'x'.repeat(4000) }));
    assert.equal((await store.putCreateOnly(k, body(1), 'application/json')).status, 'created');
    for (const gen of [2, 3]) {
      const current = await secondClient.get(k);
      assert.doesNotMatch(current.token, /^W\//, `GET returned a weak token ${current.token}`);
      const result = await store.putIfMatch(k, body(gen), current.token, 'application/json');
      assert.equal(result.status, 'ok', `CAS with the GET token for generation ${gen}`);
    }
  });

  test('C3 missing pointer: If-Match on an absent key does not create it', async () => {
    const { store, secondClient } = ctx();
    const existing = key('some.json');
    const { token } = await store.putCreateOnly(existing, rand('e'));
    const absent = key('absent.json');
    const result = await store.putIfMatch(absent, rand('x'), token, 'application/json');
    assert.ok(['missing', 'precondition_failed'].includes(result.status), `got ${result.status}`);
    assert.deepEqual(await secondClient.get(absent), { status: 'missing' });
    // The first reference is created with C1.
    const created = await store.putCreateOnly(absent, rand('first'), 'application/json');
    assert.equal(created.status, 'created');
  });

  test('C5 read-after-write: a second client sees the new body and token immediately', async () => {
    const { store, secondClient } = ctx();
    const k = key('raw.json');
    let { token } = await store.putCreateOnly(k, rand('g1'), 'application/json');
    for (let i = 2; i <= 6; i += 1) {
      const body = rand(`g${i}`);
      const result = await store.putIfMatch(k, body, token, 'application/json');
      assert.equal(result.status, 'ok');
      const got = await secondClient.get(k);
      assert.equal(got.status, 'ok');
      assert.ok(got.body.equals(body), `generation ${i} visible to second client`);
      assert.equal(got.token, result.token);
      token = got.token;
    }
  });

  test('get on an absent key → missing', async () => {
    const { store } = ctx();
    assert.deepEqual(await store.get(key('never-written')), { status: 'missing' });
  });

  // The no-copy upload (src/publish/upload-session.ts) skips a shared media key whose size matches by `head`.
  test('head: size and content type without the bytes; an absent key → missing', async () => {
    const { store, secondClient } = ctx();
    const k = key('media-like.bin');
    const body = rand('head');
    assert.equal((await store.putCreateOnly(k, body, 'audio/mpeg')).status, 'created');
    assert.deepEqual(await secondClient.head(k), { status: 'ok', size: body.byteLength, contentType: 'audio/mpeg' });
    assert.deepEqual(await store.head(key('never-written')), { status: 'missing' });
  });

  test('keys with spaces, plus signs and non-ASCII round-trip per segment', async () => {
    const { store, secondClient } = ctx();
    const k = key('dir with space/a+b/ünï cødé (1).json');
    const body = rand('enc');
    assert.equal((await store.putCreateOnly(k, body, 'application/json')).status, 'created');
    const got = await secondClient.get(k);
    assert.equal(got.status, 'ok');
    assert.ok(got.body.equals(body));
  });

  test('C1–C5 capability probe passes (C4 is covered by the stale/existing cases)', async () => {
    const { store } = ctx();
    const report = await checkStoreCapabilities(store);
    assert.deepEqual(report.failures, []);
    assert.equal(report.ok, true);
    assert.match(report.prefix, /^_probe\/[0-9a-f]{16}\/$/);
  });
}
