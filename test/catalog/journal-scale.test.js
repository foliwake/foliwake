// The cost of replay and of a refused request grows with the work they do, not with the state they do it on:
// replaying four times as many entries takes about four times as long (a full copy of the state per entry would
// take sixteen), and a 2,000-change request refused at its last change is judged in one pass. Measured, not timed
// against a fixed budget: the ratio of two runs on the same machine.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { digestRecord } from '@foliwake/versioned-repository/canonical';

import { firstOpening } from '../../dist/catalog/journal/first-epoch.js';
import { newItemId, newRequestId } from '../../dist/catalog/journal/ids.js';
import { Replay, replay } from '../../dist/catalog/journal/replay.js';
import { createPicture, freshScope } from './journal-helpers.js';

const T = { timeout: 300_000 };
const EPOCH = 'ep_0v3k8m2q7x1c5b9n4d6f';
const AT = '2026-01-05T09:00:00Z';
const BY = 'acct_0123456789abcdef';

/** A journal of `count` entries after the opening, each creating one picture. */
function journalOf(scope, count) {
  const entries = [firstOpening(scope, EPOCH, AT, BY)];
  for (let n = 0; n < count; n += 1) {
    const last = entries.at(-1);
    const changes = [createPicture(scope, `scale/p${n}`, n)];
    const request = { id: newRequestId(AT), at: AT, by: BY, payload: digestRecord(changes) };
    entries.push({ ...last, seq: last.seq + 1, prev: digestRecord(last), request, changes });
  }
  return entries;
}

function msOf(work) {
  const start = process.hrtime.bigint();
  work();
  return Number(process.hrtime.bigint() - start) / 1e6;
}

test('replaying four times the entries costs about four times as much, not sixteen', T, () => {
  const scope = freshScope();
  const small = journalOf(scope, 2_000);
  const large = journalOf(scope, 8_000);
  replay(scope, small); // warm up the code paths
  const smallMs = Math.min(
    msOf(() => replay(scope, small)),
    msOf(() => replay(scope, small)),
  );
  const largeMs = Math.min(
    msOf(() => replay(scope, large)),
    msOf(() => replay(scope, large)),
  );
  assert.equal(Object.keys(replay(scope, large).items).length, 8_000);
  const ratio = largeMs / smallMs;
  assert.ok(ratio < 8, `${smallMs.toFixed(0)} ms for 2,000, ${largeMs.toFixed(0)} ms for 8,000: ratio ${ratio}`);
});

test('a 2,000-change request refused at its last change is judged once, with that change named', T, () => {
  const scope = freshScope();
  const state = new Replay(scope);
  for (const entry of journalOf(scope, 2_000)) state.apply(entry);
  const changes = Array.from({ length: 1_999 }, (_, n) => createPicture(scope, `big/p${n}`, n));
  const unknown = {
    op: 'version.add',
    item: newItemId(scope),
    expect: { rev: 1 },
    version: { sha256: 'a'.repeat(64), ext: 'png', bytes: 1, class: 'private' },
  };
  changes.push(unknown);
  const request = { id: newRequestId(AT), at: AT, by: BY, payload: digestRecord(changes) };
  const entry = { ...firstOpening(scope, EPOCH, AT, BY), seq: state.seq + 1, prev: state.last, request, changes };
  let outcome;
  const ms = msOf(() => ({ outcome } = state.judge(entry)));
  assert.equal(outcome.reason, 'unknown-item');
  assert.equal(outcome.failed.index, 1_999);
  assert.equal(state.seq, 2_001, 'judging changes nothing');
  const one = { ...entry, changes: [unknown], request: { ...request, payload: digestRecord([unknown]) } };
  const oneMs = Math.max(
    msOf(() => state.judge(one)),
    0.05,
  );
  assert.ok(ms / oneMs < 2_000 * 4, `${ms.toFixed(1)} ms for 2,000 changes, ${oneMs.toFixed(2)} ms for one`);
});
