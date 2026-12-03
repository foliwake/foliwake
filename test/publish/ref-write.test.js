// R3 P8a: the package's restorable single-shot ref write (D7). A handle is immutable and is
// restored from existing intent fields only; writeRefOnce sends exactly its bytes once (create-only
// or If-Match), never reads, never retries, and maps the store's answers to applied / conflict /
// unknown.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { prepareRefWrite, restoreRefWrite, writeRefOnce } from '@foliwake/versioned-repository/foliwake-records';
import { StoreError } from '../../dist/store/errors.js';
import { createMemoryStore } from '../../dist/store/memory.js';

const BODY = '{"channel":"live","generation":2,"operation":"op_1","schema":"site-ref/1","site":"s","site_release":"sr_1"}';

test('a prepared handle is frozen and fixes key, body and precondition', () => {
  const write = prepareRefWrite({ channel: 'preview', body: BODY, expected: { kind: 'token', token: '"t1"' } });
  assert.deepEqual({ ...write, expected: { ...write.expected } }, { key: 'refs/preview.json', channel: 'preview', body: BODY, expected: { kind: 'token', token: '"t1"' } });
  assert.ok(Object.isFrozen(write) && Object.isFrozen(write.expected));
  assert.throws(() => {
    'use strict';
    write.body = 'x';
  }, TypeError);
  assert.throws(() => prepareRefWrite({ channel: 'live', body: BODY, expected: { kind: 'token', token: '' } }), /non-empty token/);
});

// A restored intent: its body is the ref its commit writes (P8b checks that).
const refBody = (channel, over = {}) => JSON.stringify({ channel, committed_at: 'T', generation: 2, operation: 'op_1', schema: 'site-ref/1', site: 's', site_release: 'sr_1', ...over });
const intentOf = (channel, rest, body = refBody(channel)) => ({ site: 's', operation_id: 'op_1', channel, target: { site_release: 'sr_1', generation: 2 }, cas_body: body, ...rest });

test('restore uses only existing intent fields: cas_body as the body; absent for init and a first preview, the base token otherwise', () => {
  const cases = [
    [intentOf('live', { init: true, base: null }), { key: 'refs/live.json', expected: { kind: 'absent' } }],
    [intentOf('preview', { init: false, base: { ref_token: null } }), { key: 'refs/preview.json', expected: { kind: 'absent' } }],
    [intentOf('preview', { init: false, base: { ref_token: '"p"' } }), { key: 'refs/preview.json', expected: { kind: 'token', token: '"p"' } }],
    [intentOf('live', { init: false, base: { ref_token: '"l"' } }), { key: 'refs/live.json', expected: { kind: 'token', token: '"l"' } }],
  ];
  for (const [fields, want] of cases) {
    const write = restoreRefWrite(fields);
    assert.equal(write.body, fields.cas_body, 'byte for byte');
    assert.deepEqual({ key: write.key, expected: { ...write.expected } }, want, JSON.stringify(fields));
  }
  // A live update without a base token cannot be restored (the publisher's own required() fails first).
  assert.throws(() => restoreRefWrite(intentOf('live', { init: false, base: { ref_token: null } })), /base\.ref_token/);
});

/** A memory store wrapper that records calls and can fail a call. */
function recording({ fail = null } = {}) {
  const store = createMemoryStore();
  const calls = [];
  return {
    store,
    calls,
    wrapped: {
      get: async (key) => {
        calls.push(['get', key]);
        return store.get(key);
      },
      putCreateOnly: async (key, bytes, ct) => {
        calls.push(['putCreateOnly', key, Buffer.from(bytes).toString('utf8'), ct]);
        if (fail) throw fail;
        return store.putCreateOnly(key, bytes, ct);
      },
      putIfMatch: async (key, bytes, token, ct) => {
        calls.push(['putIfMatch', key, Buffer.from(bytes).toString('utf8'), token, ct]);
        if (fail) throw fail;
        return store.putIfMatch(key, bytes, token, ct);
      },
    },
  };
}

test('writeRefOnce: create-only applies once, then conflicts as "exists"; exactly one call each, no reads', async () => {
  const { wrapped, calls } = recording();
  const write = prepareRefWrite({ channel: 'live', body: BODY, expected: { kind: 'absent' } });
  const first = await writeRefOnce(wrapped, write);
  assert.equal(first.status, 'applied');
  assert.equal(typeof first.token, 'string');
  assert.deepEqual(await writeRefOnce(wrapped, write), { status: 'conflict', reason: 'exists' });
  assert.deepEqual(calls, [
    ['putCreateOnly', 'refs/live.json', BODY, 'application/json'],
    ['putCreateOnly', 'refs/live.json', BODY, 'application/json'],
  ]);
});

test('writeRefOnce: If-Match applies on the current token, conflicts as "changed" on a stale one and as "missing" when the ref is gone (never recreated)', async () => {
  const { store, wrapped, calls } = recording();
  const created = await store.putCreateOnly('refs/live.json', Buffer.from('{}'), 'application/json');
  const applied = await writeRefOnce(wrapped, prepareRefWrite({ channel: 'live', body: BODY, expected: { kind: 'token', token: created.token } }));
  assert.equal(applied.status, 'applied');
  assert.deepEqual(await writeRefOnce(wrapped, prepareRefWrite({ channel: 'live', body: BODY, expected: { kind: 'token', token: created.token } })), { status: 'conflict', reason: 'changed' });
  assert.deepEqual(await writeRefOnce(wrapped, prepareRefWrite({ channel: 'preview', body: BODY, expected: { kind: 'token', token: '"gone"' } })), { status: 'conflict', reason: 'missing' });
  assert.equal((await store.get('refs/preview.json')).status, 'missing', 'an update never creates the ref');
  assert.ok(calls.every(([op]) => op === 'putIfMatch'), 'no reads');
  assert.equal(calls.length, 3);
});

test('writeRefOnce: ambiguous and unavailable store errors are "unknown" with the cause; anything else propagates; no retry', async () => {
  for (const kind of ['ambiguous', 'unavailable']) {
    const cause = new StoreError(kind, `lost ${kind}`);
    const { wrapped, calls } = recording({ fail: cause });
    const outcome = await writeRefOnce(wrapped, prepareRefWrite({ channel: 'live', body: BODY, expected: { kind: 'token', token: '"t"' } }));
    assert.deepEqual(outcome, { status: 'unknown', cause });
    assert.equal(calls.length, 1, 'no retry');
  }
  for (const fail of [new StoreError('integrity', 'bad'), new TypeError('socket gone')]) {
    const { wrapped } = recording({ fail });
    await assert.rejects(writeRefOnce(wrapped, prepareRefWrite({ channel: 'live', body: BODY, expected: { kind: 'absent' } })), (error) => error === fail);
  }
});
