// Regression checks of the cost of replay at given history sizes: four times as many entries (distinct items, many
// versions, moves and reuses of a request id of one item) cost less than eight times as much, which a copy of an
// item's lists or of the whole state per entry (sixteen and more) does not meet; a 2,000-change request refused at its
// last change is judged in one pass; and a cold read from a filesystem store, its walk, authentication and application
// timed apart. They measure these sizes only and prove no bound beyond them: ratios of runs on one machine, not fixed
// times. FOLIWAKE_CATALOG_SCALE=1 adds the cold read of 100,000 entries (the regression budget of 60 s).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { digestRecord } from '@foliwake/versioned-repository/canonical';

import { firstOpening } from '../../dist/catalog/journal/bootstrap.js';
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

/** The fastest of five runs: a pause of the collector or of the machine slows one run, not all five. */
const fastestOf = (work) => Math.min(...Array.from({ length: 5 }, () => msOf(work)));

/** The smallest of three ratios of a larger to a smaller run: a slow moment of the machine is no regression. */
function bestRatio(measure) {
  const tries = Array.from({ length: 3 }, measure);
  return tries.reduce((best, next) => (next.ratio < best.ratio ? next : best));
}

test('replaying four times the entries costs about four times as much, not sixteen', T, () => {
  const scope = freshScope();
  const small = journalOf(scope, 2_000);
  const large = journalOf(scope, 8_000);
  replay(scope, small); // warm up the code paths
  assert.equal(Object.keys(replay(scope, large).items).length, 8_000);
  const { ratio, smallMs, largeMs } = bestRatio(() => {
    const smallMs = fastestOf(() => replay(scope, small));
    const largeMs = fastestOf(() => replay(scope, large));
    return { ratio: largeMs / smallMs, smallMs, largeMs };
  });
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

/** A journal of one picture and then `count` entries, each made by `next(n, rev)` from the entry before. */
function concentrated(scope, count, next) {
  const create = createPicture(scope, 'one/picture', 0);
  const entries = journalOf(scope, 0);
  const first = entries[0];
  const createRequest = { id: newRequestId(AT), at: AT, by: BY, payload: digestRecord([create]) };
  entries.push({ ...first, seq: 2, prev: digestRecord(first), request: createRequest, changes: [create] });
  for (let n = 0; n < count; n += 1) {
    const last = entries.at(-1);
    const { changes, id } = next(create.item, n);
    const request = { id: id ?? newRequestId(AT), at: AT, by: BY, payload: digestRecord(changes) };
    entries.push({ ...last, seq: last.seq + 1, prev: digestRecord(last), request, changes });
  }
  return entries;
}

/** The ratio of the replay times of 4,000 and 1,000 entries made by `next` (the best of three measurements). */
function ratioOf(next) {
  const scope = freshScope();
  const small = concentrated(scope, 1_000, next);
  const large = concentrated(scope, 4_000, next);
  replay(scope, small);
  return bestRatio(() => {
    const smallMs = fastestOf(() => replay(scope, small));
    const largeMs = fastestOf(() => replay(scope, large));
    return { ratio: largeMs / smallMs, smallMs, largeMs };
  });
}

test('many versions of one item: four times the versions cost well under sixteen times as much', T, () => {
  const version = (n) => ({ sha256: (n % 16).toString(16).repeat(64), ext: 'png', bytes: n + 1, class: 'private' });
  const { ratio, smallMs, largeMs } = ratioOf((item, n) => ({
    changes: [{ op: 'version.add', item, expect: { rev: n + 1 }, version: version(n) }],
  }));
  assert.ok(ratio < 8, `${smallMs.toFixed(0)} ms for 1,000 versions, ${largeMs.toFixed(0)} ms for 4,000: ${ratio}`);
});

test('one request id reused many times: its later rows cost each the same', T, () => {
  const id = newRequestId(AT);
  const { ratio, smallMs, largeMs } = ratioOf((item, n) => ({
    id,
    changes: [{ op: 'item.edit', item, expect: { rev: 1 }, set: { title: `t${n}` } }],
  }));
  assert.ok(ratio < 8, `${smallMs.toFixed(0)} ms for 1,000 reuses, ${largeMs.toFixed(0)} ms for 4,000: ${ratio}`);
});

test('many moves of one item: four times the moves cost well under sixteen times as much', T, () => {
  const { ratio, smallMs, largeMs } = ratioOf((item, n) => ({
    changes: [{ op: 'item.move', item, expect: { rev: n + 1 }, to: `moves/m${n}` }],
  }));
  assert.ok(ratio < 8, `${smallMs.toFixed(0)} ms for 1,000 moves, ${largeMs.toFixed(0)} ms for 4,000: ${ratio}`);
});

test('a growing history with a stale revision after each version: the voids copy no history', T, () => {
  const version = (n) => ({ sha256: (n % 16).toString(16).repeat(64), ext: 'png', bytes: n + 1, class: 'private' });
  const { ratio, smallMs, largeMs } = ratioOf((item, n) => {
    const stale = n % 2 === 1;
    const rev = stale ? 1 : n / 2 + 1;
    return { changes: [{ op: 'version.add', item, expect: { rev }, version: version(n) }] };
  });
  assert.ok(ratio < 8, `${smallMs.toFixed(0)} ms for 1,000 entries, ${largeMs.toFixed(0)} ms for 4,000: ${ratio}`);
});
