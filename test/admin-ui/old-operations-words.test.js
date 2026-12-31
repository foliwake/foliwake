// What the dashboard says about the long lists of old operations (admin-ui/src/screens/activity/old-operations/words.ts).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { importSource } from './ts-source.js';

process.env.TZ = 'Europe/Berlin';
const words = await importSource('screens/activity/old-operations/words.ts');
const { byText, dueText, problemText, settingText, sizeText } = words;

const VIEW = { keepDays: { value: 90 }, approval: null, lastCleaning: null, due: null, startsAt: null };
const approved = (keepDays) => ({ keepDays, by: 'account:acc_1', at: '2026-01-20T09:31:00.000Z' });
const CLEANING = { startedAt: '2025-01-20T09:31:00.000Z', previews: 1, publications: 0, syncs: 0, bytes: 2e6 };

test('sizes: small, usual and large ones', () => {
  assert.deepEqual([0, 5e4, 1.55e6, 1.804e8].map(sizeText), [
    'less than 0.1 MB',
    'less than 0.1 MB',
    '1.6 MB',
    '180 MB',
  ]);
});

test('the line, for one operation and for many', () => {
  assert.equal(dueText(VIEW), null);
  const due = { operations: 210, bytes: 1.8e8 };
  assert.equal(dueText({ ...VIEW, due }), 'Details of 210 operations older than 90 days can go (180 MB).');
  assert.match(dueText({ ...VIEW, due: { operations: 1, bytes: 0 } }), /^Details of 1 operation older/);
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

test('the last removal, whole or stopped early; not while another one runs', () => {
  const done = { ...VIEW, approval: approved(90), lastCleaning: { ...CLEANING, ended: 'done' } };
  assert.match(settingText(done), / Last removal 20 Jan 2025 10:31: 1 operation \(2\.0 MB\)\.$/);
  const early = { ...done, lastCleaning: { ...CLEANING, ended: 'busy' } };
  assert.match(settingText(early), /it stopped before the end, and the rest goes later\.$/);
  assert.doesNotMatch(settingText({ ...done, isRemoving: true }), /Last removal/);
});

test('problems: the operation when there is one, and since when only for a wait', () => {
  const problem = { kind: 'unclear', since: '2025-01-20T09:31:00.000Z', operation: null, reason: 'it is damaged' };
  assert.equal(problemText(problem), 'The details of old operations cannot be removed now: it is damaged.');
  const waiting = problemText({ ...problem, kind: 'waiting', operation: 'co_1' });
  assert.match(waiting, /since 20 Jan 2025 10:31: operation co_1: it is damaged\.$/);
});

test('who decided, without an ID', () => {
  const found = ['default:new-site', 'account:acc_1', 'operator:cli'].map(byText);
  assert.deepEqual(found, ['the default of a new website', 'decided here', 'decided with the command']);
});
