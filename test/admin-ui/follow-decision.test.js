// What became of a choice whose answer was lost (screens/activity/old-operations/follow-decision.ts).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { importSource } from './ts-source.js';

const source = await importSource('screens/activity/old-operations/follow-decision.ts');
const { NO_RECORD, UNREADABLE, fateOf, followDecision } = source;

const DECISION = { id: 'abc', choice: 'remove', since: '2027-01-01T00:00:00.000Z', step: 'asked', end: null };
const ended = (isApproved, text = null) => ({ ...DECISION, step: 'ended', end: { isApproved, text } });
const failure = (status) => Object.assign(new Error('failed'), { status });

/** Follows through these answers of the server; an Error is a request that fails. */
async function follow(answers, isWanted = () => true) {
  let reads = 0;
  const read = async () => {
    const decision = answers[reads++];
    assert.notEqual(decision, undefined, 'it asked too often');
    if (decision instanceof Error) throw decision;
    return { decision };
  };
  const text = await followDecision({ read, isWanted, pause: async () => {} });
  return { text, reads };
}

test('what the server says of the choice', () => {
  assert.deepEqual(fateOf(DECISION), { state: 'open' });
  assert.deepEqual(fateOf({ ...DECISION, step: 'approved' }), { state: 'approved' });
  assert.deepEqual(fateOf(ended(true)), { state: 'approved' });
  assert.deepEqual(fateOf(ended(false, 'changed')), { state: 'refused', text: 'changed' });
  assert.deepEqual(fateOf(ended(null, 'not known')), { state: 'refused', text: 'not known' });
});

test('it asks until the server says how it ended, also while the server is out of reach', async () => {
  const gone = [failure(0), failure(500), failure(503)];
  assert.deepEqual(await follow([...gone, DECISION, DECISION, ended(true)]), { text: null, reads: 6 });
  assert.deepEqual(await follow([DECISION, ended(false, 'changed')]), { text: 'changed', reads: 2 });
});

test('a refusal that is final ends it: signed out, without the right, or no such website', async () => {
  for (const status of [401, 403, 404]) {
    assert.deepEqual(await follow([DECISION, failure(status)]), { text: UNREADABLE, reads: 2 }, String(status));
  }
  assert.match(UNREADABLE, /cannot be read any more/);
});

test('a server without a record of it is asked twice, for the choice can still be on its way', async () => {
  assert.deepEqual(await follow([null, ended(true)]), { text: null, reads: 2 });
  assert.deepEqual(await follow([null, null]), { text: NO_RECORD, reads: 2 });
});

test('it ends when nobody waits any more', async () => {
  let left = 2;
  assert.deepEqual(await follow([DECISION, DECISION, DECISION], () => left-- > 0), { text: null, reads: 2 });
});
