// The storage move's words and numbers without a browser: what a plan includes and its recap lines, the
// typed site ID, the places' names, the four steps and their state, how far the line is inked, the measured
// time left (never guessed), and the failure's headline, from the synthetic answers of storage-run-routes.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MOVES, PLANS } from './storage-run-routes.js';
import { importSource } from './ts-source.js';

const run = await importSource('screens/storage/run/run-texts.ts');
const plan = await importSource('screens/storage/move/plan-texts.ts');
const { latestReads } = await importSource('screens/storage/run/latest-read.ts');
const { pollDelay, MAX_BACKOFF_MS } = await importSource('lib/poll-delay.ts');

/** Reads whose answers the test gives, one by one and in any order. */
function manualReads() {
  const requests = [];
  const shown = [];
  const fetch = () =>
    new Promise((resolve, reject) => {
      requests.push({ resolve, reject });
    });
  return { requests, shown, reads: latestReads(fetch, (value) => shown.push(value)) };
}

/** Whether `promise` has settled by the next turn of the event loop. */
async function isSettled(promise) {
  let done = false;
  void promise.then(() => (done = true));
  await new Promise((resolve) => setImmediate(resolve));
  return done;
}

test('a plan in words: the amount, what it includes, the places, publishing meanwhile', () => {
  assert.equal(plan.amountText(PLANS.copy), '3,912 files, 2.4 GB');
  assert.equal(plan.amountText({ ...PLANS.copy, truncated: true }), 'at least 3,912 files, 2.4 GB');
  const none = { live: false, preview: false, branchPreviews: 0, media: 0, codeReleases: 0, releases: 0 };
  assert.deepEqual(plan.includedItems(none), []);
  assert.deepEqual(plan.includedItems({ ...none, live: true, media: 1, releases: 1 }), [
    'Live',
    '1 media file',
    '1 site release, older ones too',
  ]);
  assert.equal(plan.placeLine(PLANS.copy.to), 'Cloudflare R2, bucket foliwake-learn2');
  assert.equal(plan.placeLine(PLANS.copy.from), 'This server’s disk, folder /data/storage/foliwake-default-learn');
  assert.equal(plan.placeLine({ kind: 's3' }), 'AWS S3');
  assert.match(plan.meanwhileText('learn', false), /Publishing goes on while the files copy/);
  assert.match(plan.meanwhileText('learn', true), /branch previews of learn wait until the move ends or is stopped/);
  assert.equal(plan.typedMatches(' learn ', 'learn'), true);
  assert.equal(plan.typedMatches('Learn', 'learn'), false);
});

test('places: the kind’s name; old and new bucket when both are of one kind', () => {
  assert.equal(run.placeName(MOVES.progress, 'from'), 'this server’s disk');
  assert.equal(run.placeName(MOVES.progress, 'to'), 'Cloudflare R2');
  const r2ToR2 = { from: { kind: 'r2' }, to: { kind: 'r2' } };
  assert.equal(run.placeName(r2ToR2, 'to'), 'the new R2 bucket');
  assert.equal(run.placeName(r2ToR2, 'from'), 'the old R2 bucket');
  assert.equal(run.capitalized('the new R2 bucket'), 'The new R2 bucket');
});

test('which states run, wait for the owner, or neither', () => {
  for (const key of ['progress', 'stopping', 'finishing']) assert.equal(run.isActive(MOVES[key]), true, key);
  for (const key of ['stopped', 'failed', 'stalled']) assert.equal(run.isPaused(MOVES[key]), true, key);
  assert.equal(run.isActive(MOVES.done), false);
  assert.equal(run.isPaused(MOVES.done), false);
  assert.equal(run.isActive(null), false);
});

test('the summary is read again when a run ends, and when a move is first seen finished', () => {
  assert.equal(run.settlesSummary(MOVES.progress, MOVES.done), true, 'ran, then done');
  assert.equal(run.settlesSummary(MOVES.progress, MOVES.stopped), true, 'ran, then stopped');
  assert.equal(run.settlesSummary(null, MOVES.done), true, 'never seen running: done at the first read');
  assert.equal(run.settlesSummary(MOVES.done, MOVES.done), false, 'the same finished move again');
  assert.equal(run.settlesSummary(null, MOVES.progress), false, 'still running');
  assert.equal(run.settlesSummary(MOVES.done, null), false);
});

test('reads in order: a late older answer is ignored, the newer one stays shown', async () => {
  const { requests, shown, reads } = manualReads();
  const older = reads.read();
  const newer = reads.read();
  requests[1].resolve('stopping');
  await newer.settled;
  requests[0].resolve('running');
  await older.answered;
  assert.deepEqual(shown, ['stopping'], 'the older answer is never shown');
  assert.equal(await isSettled(older.settled), true);
});

test('a read replaced by a newer one settles with it, even if its own answer never comes', async () => {
  const { requests, shown, reads } = manualReads();
  const stuck = reads.read();
  assert.equal(await isSettled(stuck.settled), false);
  const poll = reads.read();
  assert.equal(await isSettled(stuck.settled), false, 'not before the newer read is shown');
  requests[1].resolve('failed');
  await poll.answered;
  assert.equal(await isSettled(stuck.settled), true, 'settled although its request still waits');
  assert.equal(await isSettled(stuck.answered), false);
  assert.deepEqual(shown, ['failed']);
});

test('invalidate ignores reads on their way; the next read settles them; a failed read settles', async () => {
  const { requests, shown, reads } = manualReads();
  const before = reads.read();
  reads.invalidate();
  requests[0].resolve('running');
  await before.answered;
  assert.deepEqual(shown, []);
  assert.equal(await isSettled(before.settled), false, 'it waits for the read that replaces it');
  const after = reads.read();
  requests[1].reject(new Error('offline'));
  await after.settled;
  assert.equal(await isSettled(before.settled), true);
  assert.deepEqual(shown, []);
});

test('a poll pauses longer after each failed read, up to a minute; a failed read says it did not reach', async () => {
  assert.equal(pollDelay(30_000, 0), 30_000);
  assert.equal(pollDelay(30_000, 1), 60_000);
  assert.equal(pollDelay(1_000, 3), 8_000);
  assert.equal(pollDelay(1_000, 40), MAX_BACKOFF_MS);
  const { requests, reads } = manualReads();
  const failing = reads.read();
  requests[0].reject(new Error('connection refused'));
  assert.equal(await failing.answered, false);
  const reaching = reads.read();
  requests[1].resolve('running');
  assert.equal(await reaching.answered, true);
});

test('the four steps: done before the current one, its state, next after it', () => {
  const states = (move) => run.stepLines('learn', move).map((s) => s.state);
  assert.deepEqual(states(MOVES.progress), ['run', 'todo', 'todo', 'todo']);
  assert.deepEqual(states(MOVES.verify), ['done', 'run', 'todo', 'todo']);
  assert.deepEqual(states(MOVES.stopped), ['paused', 'todo', 'todo', 'todo']);
  assert.deepEqual(states(MOVES.failed), ['failed', 'todo', 'todo', 'todo']);
  assert.deepEqual(states(MOVES.done), ['done', 'done', 'done', 'done']);
  const [copy, verify, swap] = run.stepLines('learn', MOVES.verify);
  assert.equal(copy.sub, '3,912 of 3,912 files');
  assert.equal(verify.sub, '1,700 of 3,912 files');
  assert.equal(swap.name, 'Switch learn to Cloudflare R2');
  const unknown = { ...MOVES.progress, objects: { total: null, copied: 12, verified: 0 } };
  assert.equal(run.stepLines('learn', unknown)[0].sub, '12 so far');
});

test('the line is inked by what was copied, then by the steps after it', () => {
  assert.equal(Math.round(run.inkedShare(MOVES.progress) * 1000) / 1000, 0.279);
  assert.equal(run.inkedShare({ ...MOVES.progress, bytes: { total: null, copied: 0 } }), (1284 / 3912) * 0.85);
  assert.ok(run.inkedShare(MOVES.verify) > 0.85 && run.inkedShare(MOVES.verify) < 0.9);
  assert.equal(run.inkedShare(MOVES.switch), 0.92);
  assert.equal(run.inkedShare(MOVES.done), 1);
});

test('time left is measured from what was copied, and not said before ten seconds of it', () => {
  const at = (s, bytes) => ({ at: s * 1000, bytes });
  assert.equal(run.timeLeft(MOVES.progress, []), null);
  assert.equal(run.timeLeft(MOVES.progress, [at(0, 0), at(5, 100_000_000)]), null, 'too soon');
  assert.equal(run.timeLeft(MOVES.progress, [at(0, 0), at(20, 0)]), null, 'nothing copied: no guess');
  // 10 MB a second; 1,612 MB left: 161.2 s, about 3 minutes.
  const samples = [at(0, 588_000_000), at(20, 788_000_000)];
  assert.equal(run.timeLeft(MOVES.progress, samples), 'About 3 minutes of copying left.');
  const nearly = { ...MOVES.progress, bytes: { total: 2_400_000_000, copied: 2_390_000_000 } };
  assert.equal(run.timeLeft(nearly, samples), 'Less than a minute of copying left.');
  assert.equal(run.timeLeft(MOVES.verify, samples), null, 'only while copying');
  assert.equal(run.timeLeft(MOVES.stopped, samples), null);
});

test('a failure’s headline, the copied line and what Resume does', () => {
  assert.equal(run.failedHeadline(MOVES.failed), 'The move stopped while copying.');
  assert.equal(run.failedHeadline({ ...MOVES.failed, step: 'verify' }), 'The move stopped while checking the files.');
  assert.equal(run.failedHeadline(MOVES.stalled), 'The move stopped unexpectedly.');
  assert.equal(run.copiedLine(MOVES.failed), '2,140 of 3,912 files are on Cloudflare R2.');
  assert.match(run.resumeHint(MOVES.stopped), /^Resume goes on from file 1,285;/);
  assert.match(run.resumeHint({ ...MOVES.failed, step: 'verify' }), /^Resume goes on where the move stopped/);
  assert.equal(run.resumeHint({ ...MOVES.failed, serving: 'to' }), 'Resume finishes the last steps.');
});

test('when a move finished: today at a time, or on a day', () => {
  const now = new Date(2026, 11, 7, 12, 0);
  assert.equal(run.doneWhen(new Date(2026, 11, 7, 10, 46).toISOString(), now), 'today at 10:46');
  assert.equal(run.doneWhen(new Date(2026, 11, 3, 9, 5).toISOString(), now), 'on 3 Dec at 09:05');
  assert.equal(run.doneWhen('not a time', now), '');
});
