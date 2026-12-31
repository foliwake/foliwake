// What became of a choice whose answer was lost (screens/activity/old-operations/follow-decision.ts).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { importSource } from './ts-source.js';

const { NO_RECORD, fateOf, followDecision } = await importSource('screens/activity/old-operations/follow-decision.ts');

const SENT = { choice: 'remove', seen: 'abc' };
const DECISION = { ...SENT, since: '2027-01-01T00:00:00.000Z', step: 'asked', end: null };
const ended = (isApproved, text = null) => ({ ...DECISION, step: 'ended', end: { isApproved, text } });

/** Follows through these answers of the server; an Error is a server out of reach. */
async function follow(answers, isWanted = () => true) {
  let reads = 0;
  const read = async () => {
    const decision = answers[reads++];
    if (decision instanceof Error) throw decision;
    return { decision };
  };
  const text = await followDecision({ sent: SENT, read, isWanted, pause: async () => {} });
  return { text, reads };
}

test('only the decision about the same numbers and with the same choice is the one that was sent', () => {
  assert.equal(fateOf(null, SENT), null);
  assert.equal(fateOf({ ...DECISION, seen: 'other' }, SENT), null);
  assert.equal(fateOf({ ...DECISION, choice: 'keep' }, SENT), null);
  assert.deepEqual(fateOf(DECISION, SENT), { state: 'running' });
  assert.deepEqual(fateOf({ ...DECISION, step: 'approved' }, SENT), { state: 'approved' });
  assert.deepEqual(fateOf(ended(true), SENT), { state: 'approved' });
  assert.deepEqual(fateOf(ended(false, 'changed'), SENT), { state: 'refused', text: 'changed' });
  assert.deepEqual(fateOf(ended(null, 'not known'), SENT), { state: 'refused', text: 'not known' });
});

test('it asks until the server says how it ended, also while the server is out of reach', async () => {
  const gone = new Error('gone');
  assert.deepEqual(await follow([gone, gone, gone, DECISION, DECISION, ended(true)]), { text: null, reads: 6 });
  assert.deepEqual(await follow([DECISION, ended(false, 'changed')]), { text: 'changed', reads: 2 });
});

test('a server without a record of it is asked twice, for the choice can still be on its way', async () => {
  assert.deepEqual(await follow([null, ended(true)]), { text: null, reads: 2 });
  assert.deepEqual(await follow([null, null]), { text: NO_RECORD, reads: 2 });
  assert.doesNotMatch(NO_RECORD, /Nothing was done/);
});

test('it ends when nobody waits any more', async () => {
  let left = 2;
  assert.deepEqual(await follow([DECISION, DECISION, DECISION], () => left-- > 0), { text: null, reads: 2 });
});
