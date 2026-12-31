// What the dashboard says about the long lists of old operations (screens/activity/old-operations/words.ts and
// dialog-words.ts).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { importSource } from './ts-source.js';

process.env.TZ = 'Europe/Berlin';
const words = await importSource('screens/activity/old-operations/words.ts');
const { decisionText, dueText, lineText, problemText, settingText, sizeText } = words;
const dialog = await importSource('screens/activity/old-operations/dialog-words.ts');
const { byText, clockText, countText, meaningText, obstacleText, standingText } = dialog;

const AT = '2025-01-20T09:31:00.000Z';
const VIEW = {
  keepDays: { value: 90 },
  approval: null,
  lastCleaning: null,
  due: null,
  startsAt: null,
  problem: null,
  decision: null,
};
const approved = (keepDays) => ({ keepDays, by: 'account:acc_1', at: '2026-01-20T09:31:00.000Z' });
const CLEANING = { startedAt: AT, previews: 1, publications: 0, syncs: 0, bytes: 2e6 };

test('sizes: small, usual and large ones', () => {
  assert.deepEqual([0, 5e4, 1.55e6, 1.804e8].map(sizeText), [
    'less than 0.1 MB',
    'less than 0.1 MB',
    '1.6 MB',
    '180 MB',
  ]);
});

test('the line says what was counted, when and by which setting, and not what can go now', () => {
  assert.equal(dueText(VIEW), null);
  const due = { operations: 210, bytes: 1.8e8, at: AT, keepDays: 90, obstacle: null };
  const counted =
    'When the server last looked, 20 Jan 2025 10:31, ' +
    'it counted 210 operations with details older than 90 days (180 MB).';
  assert.equal(dueText({ ...VIEW, due }), counted);
  assert.match(dueText({ ...VIEW, due: { ...due, operations: 1 } }), /it counted 1 operation with details/);
  assert.equal(dueText({ ...VIEW, due, keepDays: { value: 30 } }), `${counted} The setting is 30 days now.`);
  const obstacle = { operation: 'co_1', reason: 'sync is not finished (running)' };
  const blocked = dueText({ ...VIEW, due: { ...due, obstacle } });
  assert.equal(blocked, `${counted} Nothing could be removed then: operation co_1: sync is not finished (running).`);
  assert.doesNotMatch(blocked, /can go/);
});

test('what was decided: nothing, the longer time, everything kept', () => {
  assert.equal(settingText(VIEW), null);
  assert.match(settingText({ ...VIEW, approval: approved(120) }), /older than 120 days by itself\.$/);
  assert.match(settingText({ ...VIEW, approval: approved(30) }), /older than 90 days by itself\.$/);
  assert.equal(settingText({ ...VIEW, approval: approved('forever') }), 'The details of all operations are kept.');
  const bySetting = settingText({ ...VIEW, keepDays: { value: 'forever' }, approval: approved(90) });
  assert.match(bySetting, /are kept, by the setting of this website\.$/);
  const starts = settingText({ ...VIEW, approval: approved(90), startsAt: '2025-03-10T09:00:00.000Z' });
  assert.match(starts, /It begins 10 Mar 2025 10:00, once it has run for a week without a break\.$/);
});

test('the last removal says how it ended, and promises the rest only when the server goes on by itself', () => {
  const lastWith = (ended, more = {}) =>
    settingText({ ...VIEW, approval: approved(90), lastCleaning: { ...CLEANING, ended }, ...more });
  assert.match(lastWith('done'), / Last removal 20 Jan 2025 10:31: 1 operation \(2\.0 MB\)\.$/);
  const busy = /2\.0 MB\); it ended early, for something else worked on the site/;
  assert.match(lastWith('busy'), new RegExp(`${busy.source}\\. What was left goes later\\.$`));
  const problem = { kind: 'unclear', since: null, seenAt: null, operation: null, reason: 'it is damaged' };
  for (const more of [
    { approval: null },
    { approval: approved('forever') },
    { keepDays: { value: 'forever' } },
    { problem },
  ]) {
    assert.match(lastWith('busy', more), new RegExp(`${busy.source}\\.$`));
  }
  assert.match(lastWith('approval-changed', { approval: approved('forever') }), /somebody decided otherwise\.$/);
  assert.match(lastWith('failed'), /it ended early with an error\./);
  assert.match(lastWith(null), /its end was not noted: it still runs elsewhere, or its process was stopped\.$/);
});

test('a decision that runs, and one that was not carried out; the lines below say what an approved one did', () => {
  const decision = { choice: 'remove', since: AT, step: 'asked', end: null };
  assert.equal(decisionText(null), null);
  assert.match(decisionText(decision), /^The choice of 20 Jan 2025 10:31 to remove old details is being carried out/);
  assert.match(decisionText(decision), /Nothing is approved yet\.$/);
  assert.match(decisionText({ ...decision, step: 'approved' }), /is approved\. Removing now…$/);
  assert.match(decisionText({ ...decision, choice: 'keep' }), /to keep everything is being carried out/);
  const ended = (isApproved, text = null) => ({ ...decision, step: 'ended', end: { isApproved, text } });
  assert.equal(decisionText(ended(true)), null);
  assert.match(decisionText(ended(false, 'Something changed.')), /was not carried out\. Something changed\.$/);
  assert.match(decisionText(ended(null, 'Look at what holds now.')), /has no clear end\. Look at what holds now\.$/);
  const removing = { ...VIEW, approval: approved(90), lastCleaning: { ...CLEANING, ended: null } };
  assert.doesNotMatch(settingText({ ...removing, decision: { ...decision, step: 'approved' } }), /Last removal/);
});

test('the line: what runs, then the latest choice; a record of an earlier decision says nothing of it', () => {
  const record = { choice: 'remove', since: AT, step: 'ended', end: { isApproved: false, text: 'Nothing was done.' } };
  const later = { ...record, since: '2025-01-20T10:00:00.000Z' };
  const latest = (status, text = null) => ({ id: 'a', choice: 'remove', status, text, earlier: AT });
  assert.match(lineText(record, null), /Nothing was done\.$/);
  assert.match(lineText({ ...record, step: 'asked', end: null }, latest('sent')), /is being carried out/);
  for (const decision of [record, later, null]) {
    assert.match(lineText(decision, latest('sent')), /is on its way/);
    assert.match(lineText(decision, latest('lost')), /answer of the server did not come/);
    assert.equal(lineText(decision, latest('unknown', 'It is not known.')), 'It is not known.');
  }
  assert.equal(lineText(record, latest('approved')), null);
  assert.equal(lineText(record, latest('refused', 'Busy.')), 'Busy.');
  assert.match(lineText(later, latest('refused', 'Busy.')), /Nothing was done\.$/);
  assert.equal(lineText(null, null), null);
});

test('problems: what is so now, and what the last look met, with the operation when there is one', () => {
  const problem = { kind: 'unclear', since: AT, seenAt: null, operation: null, reason: 'it is damaged' };
  assert.equal(problemText(problem), 'The details of old operations cannot be removed now: it is damaged.');
  const seen = problemText({ ...problem, seenAt: AT });
  assert.match(seen, /could not be removed when the server last looked, 20 Jan 2025 10:31: it is damaged\.$/);
  const waiting = problemText({ ...problem, kind: 'waiting', seenAt: AT, operation: 'co_1' });
  assert.match(waiting, /since 20 Jan 2025 10:31: operation co_1: it is damaged\.$/);
  const held = problemText({ ...problem, kind: 'held', seenAt: AT, reason: 'no steady week' });
  assert.match(held, /could remove no old details by itself when it last looked, 20 Jan 2025 10:31: no steady week\.$/);
  const locked = problemText({ ...problem, kind: 'locked', seenAt: AT, reason: 'the site is busy' });
  assert.match(locked, /last looked, 20 Jan 2025 10:31, the site is busy\. If that process is surely gone, run /);
});

const amount = (operations, bytes = 0) => ({ operations, bytes });
function numbersWith({ count = 2, ...more } = {}) {
  const removable = { previews: amount(count, 1e6), publications: amount(0), syncs: amount(0) };
  const report = { keepDays: { value: 90 }, cutOff: AT, scannedAt: '2025-04-20T09:31:00.000Z', blocked: null };
  return { isOwnDatabase: true, report: { ...report, removable, ...more } };
}
const BLOCKED = { first: [{ operation: 'co_1', detail: 'sync is not finished' }] };

test('the dialog: the clock and the time before which lists are old, also when nothing goes now', () => {
  for (const count of [0, 2]) {
    const text = clockText(numbersWith({ count }));
    assert.match(text, /by the server’s clock\. Old enough is what ended before .*, more than 90 days earlier\.$/);
  }
  assert.match(clockText(numbersWith({ cutOff: null })), /The setting of this website keeps everything/);
});

test('the dialog: what is old enough, why nothing goes, and what a yes means then', () => {
  const some = numbersWith();
  assert.equal(
    countText(some),
    'Lists of 2 operations (1.0 MB) are old enough: 2 previews, 0 publications and 0 syncs.',
  );
  assert.match(countText(numbersWith({ blocked: BLOCKED })), /None of them can go while that is so\.$/);
  assert.match(
    countText(numbersWith({ count: 0 })),
    /would go now\. The newest releases, .* keep theirs at any age\.$/,
  );
  assert.match(meaningText(some), /^If you say yes, these lists go now, and the server goes on by itself/);
  assert.match(meaningText(numbersWith({ count: 0 })), /^If you say yes, nothing goes now, but the server goes on/);
});

test('the dialog: what is in the way of a removal, and what of any decision', () => {
  assert.equal(obstacleText(numbersWith()), null);
  const blocked = numbersWith({ blocked: BLOCKED });
  assert.equal(obstacleText(blocked), 'Nothing can be removed now: operation co_1: sync is not finished.');
  assert.match(obstacleText({ ...blocked, isOwnDatabase: false }), /^Nothing can be decided here: operation co_1/);
  assert.match(obstacleText({ ...numbersWith(), isOwnDatabase: false }), /this website has no operations\.$/);
});

test('the dialog: what is approved, and what the setting makes of it', () => {
  const standing = (setting, keepDays) => standingText(setting, { keepDays });
  assert.match(
    standing(30, 90),
    /never before they are 90 days old\. The setting of this website is 30 days, .* 90 days\.$/,
  );
  assert.match(
    standing(120, 90),
    /never before they are 90 days old\. The setting .* is 120 days, .* stay 120 days\.$/,
  );
  assert.match(standing('forever', 90), /The setting of this website keeps everything, so none goes\.$/);
  assert.match(standing(90, 'forever'), /“keep everything”, whatever the setting of this website says\.$/);
});

test('who decided, without an ID', () => {
  const found = ['account:acc_1', 'operator:cli'].map(byText);
  assert.deepEqual(found, ['decided here', 'decided with the command']);
});
