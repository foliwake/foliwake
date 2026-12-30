// What the dashboard says about taking a source out for good, without a browser: the plan in plain words, the steps and
// the ends, and the rows of what is left under the list of sources.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { REMOVABLE_AFTER, RemovalServer } from './source-removal-server.js';
import { importSource } from './ts-source.js';

const texts = await importSource('screens/sources/removal/removal-texts.ts');
const {
  candidatesOf,
  isRemovalOffered,
  isProbeUnread,
  isRefusedForLost,
  listedSources,
  nameWithId,
  rowOf,
  rowsOf,
  withStopped,
} = await importSource('screens/sources/removal/removed-rows.ts');

const NOW = new Date('2026-12-20T12:00:00.000Z');
const server = new RemovalServer();
const PLAN = server.plan();
server.step(PLAN.expect);
const OUT = server.plan();
const WAITING = { ...OUT, next: 'wait', preview: { release: 'sr_new', problem: null, checked: true } };
const DONE = { ...WAITING, next: 'done', files: { snapshots: 0, bytes: 0, removableAfter: REMOVABLE_AFTER } };
const LOST = { ...PLAN, expect: { ...PLAN.expect, repair: ['docs'] } };

const viewOf = (state, more = {}) => ({ state, steps: [], preview: null, notice: null, ...more });
const statesOf = (view) => texts.stepLines(view).map((step) => step.state);

describe('the plan in words', () => {
  test('what goes, with its size and when', () => {
    assert.deepEqual(texts.goesLines(PLAN, NOW), [
      'Its entry in the site’s settings',
      '3 preview pages',
      'Its files on this server (2 snapshots, 2 KB): about a week after the removal',
    ]);
    const [pages, files] = texts.goesLines(OUT, NOW);
    assert.equal(pages, '3 preview pages', 'the entry is out by now');
    assert.match(files, /: on 27 Dec or soon after$/);
  });

  test('files go with the next cleanup once their day has come', () => {
    assert.equal(texts.filesGoText(REMOVABLE_AFTER, new Date('2026-12-28T00:00:00.000Z')), 'with the next cleanup');
  });

  test('what stays, with credentials only when nobody else uses them', () => {
    const lines = texts.staysLines({ ...PLAN, credentials: ['OLD_TOKEN'] });
    assert.equal(lines.length, 4);
    assert.match(lines[2], /ids of its 3 pages: they are never used again/);
    assert.match(lines[3], /OLD_TOKEN/);
    assert.equal(texts.staysLines(PLAN).length, 3);
  });

  test('a repair is not called a removal; the rest of a removal is not called a new one', () => {
    const title = (plan) => texts.titleOf({ at: 'asking', plan, again: null }, 'Old docs');
    assert.equal(title(PLAN), 'Remove Old docs for good?');
    assert.equal(title(OUT), 'Finish the removal of Old docs?');
    assert.equal(title(LOST), 'Write back lost removals?');
  });
});

describe('the steps', () => {
  test('while the preview is made', () => {
    const state = { at: 'working', plan: OUT, step: 'preview', making: { step: 'checking' } };
    const lines = texts.stepLines(viewOf(state, { steps: ['remove'] }));
    assert.deepEqual(
      lines.map((line) => line.state),
      ['done', 'run', 'todo'],
    );
    assert.equal(lines[1].sub, 'Checking every page…');
  });

  test('what follows the yes, and what was done before it was blocked', () => {
    assert.match(texts.thenText(OUT), /preview of every page is made/);
    const fine = { release: 'sr_new', problem: null, checked: false };
    const compare = { ...OUT, next: 'remove', inSettings: false, preview: fine };
    assert.equal(texts.thenText(compare), 'Then the preview is compared, before any file goes.');
    // The entry is still in the settings, or the preview will not do: more than a comparison follows.
    assert.match(texts.thenText({ ...compare, inSettings: true }), /preview of every page is made/);
    const old = { ...fine, problem: 'It was made before the removal.' };
    assert.match(texts.thenText({ ...compare, preview: old }), /preview of every page is made/);
    assert.equal(texts.doneText([]), null);
    assert.match(texts.doneText(['repair']), /lost removals were written back/);
  });

  test('at each end', () => {
    assert.deepEqual(statesOf(viewOf({ at: 'ended', plan: WAITING, outcome: 'waiting' })), ['done', 'done', 'done']);
    const differs = { at: 'ended', plan: OUT, outcome: 'differs' };
    assert.deepEqual(statesOf(viewOf(differs, { steps: ['remove', 'preview'] })), ['done', 'done', 'failed']);
    const failed = { at: 'failed', plan: OUT, error: { code: 'PAGE_INVALID', message: 'No title.' } };
    assert.deepEqual(statesOf(viewOf(failed, { steps: ['remove'] })), ['done', 'failed', 'todo']);
    const incomplete = { at: 'ended', plan: { ...OUT, inSettings: true }, outcome: 'incomplete' };
    assert.deepEqual(statesOf(viewOf(incomplete, { steps: ['remove'] })), ['failed', 'todo', 'todo']);
  });

  test('a preview that stopped halfway: neither running nor failed', () => {
    const state = { at: 'stopped', plan: OUT, preview: { id: 'op_1' } };
    const view = viewOf(state, { steps: ['remove'] });
    assert.deepEqual(statesOf(view), ['done', 'paused', 'todo']);
    assert.equal(texts.titleOf(state, 'Old docs'), 'The removal of Old docs stopped halfway');
    assert.match(texts.statusText(view), /^Removal stopped halfway: /);
    assert.match(
      texts.againText({ at: 'asking', plan: OUT, again: 'closed' }),
      /is finished\. This is the plan of now/,
    );
  });

  test('the date the files go on is the last word', () => {
    assert.match(texts.endText(WAITING, 'waiting', NOW), /^Its files go on 27 Dec or soon after\./);
  });
});

describe('what is left under the list of sources', () => {
  const drive = { source: 'drive', plugin: 'google-docs', isProbe: false };
  const listed = { id: 'git', plugin: 'git-markdown' };
  const folder = { id: 'content', plugin: 'local-markdown' };
  const boundSources = [
    { source: 'git', plugin: 'git-markdown', pages: 2 },
    { source: 'docs', plugin: 'google-docs', pages: 4 },
  ];

  test('not finished, files that wait, and nothing once all is gone', () => {
    assert.equal(rowOf(drive, OUT, NOW).title, 'Removal not finished');
    assert.equal(rowOf(drive, WAITING, NOW).note, 'files go on 27 Dec or soon after');
    assert.equal(rowOf(drive, DONE, NOW), null);
    assert.equal(rowOf(drive, null, NOW).state, 'unread', 'a plan that cannot be read is not silence');
  });

  test('a preview that stopped halfway is told by a removal that has to go on, and by no other row', () => {
    const row = withStopped(rowOf(drive, OUT, NOW), OUT, 'op_1');
    assert.deepEqual([row.state, row.title, row.stopped], ['stopped', 'Removal stopped halfway', 'op_1']);
    assert.equal(withStopped(rowOf(drive, OUT, NOW), OUT, null).state, 'unfinished');
    const compare = { ...OUT, next: 'remove', inSettings: false };
    assert.equal(withStopped(rowOf(drive, compare, NOW), compare, 'op_1').state, 'stopped', 'also when it is there');
    assert.equal(withStopped(rowOf(drive, WAITING, NOW), WAITING, 'op_1').state, 'waiting');
    assert.equal(withStopped(rowOf(drive, PLAN, NOW), PLAN, 'op_1').state, 'unfinished', 'never taken out');
    assert.equal(withStopped(null, null, 'op_1'), null);
  });

  test('asked about: those taken out, and those with pages that the settings do not name', () => {
    const retired = [{ id: 'drive', plugin: 'google-docs', at: OUT.retired.at }];
    const asked = candidatesOf({ sources: [listed], identity: { boundSources } }, retired);
    assert.deepEqual(
      asked.map((one) => one.source),
      ['drive', 'docs'],
    );
  });

  test('nothing tells of a removal: one source is asked, a paused one first, and shown only for lost removals', () => {
    const paused = { id: 'drive', plugin: 'google-docs', enabled: false, mode: 'snapshot' };
    const [probe, ...more] = candidatesOf({ sources: [{ ...listed, enabled: true }, paused] }, []);
    assert.deepEqual([probe, more], [{ source: 'drive', plugin: 'google-docs', isProbe: true }, []]);
    assert.equal(rowOf(probe, PLAN, NOW), null, 'a paused source is no removal');
    assert.equal(rowOf(probe, LOST, NOW).state, 'repair');
  });

  test('an empty ledger proves nothing: one source is asked all the same', () => {
    const paused = { id: 'drive', plugin: 'google-docs', enabled: false, mode: 'snapshot' };
    const identity = { ledger: { observed: 0, bound: 0, published: 0 }, boundSources: [] };
    const asked = candidatesOf({ sources: [paused], identity }, []);
    assert.deepEqual(asked, [{ source: 'drive', plugin: 'google-docs', isProbe: true }]);
  });

  test('a site with one folder is asked too', () => {
    const asked = [{ source: 'content', plugin: 'local-markdown', isProbe: true }];
    assert.deepEqual(candidatesOf({ sources: [folder] }, []), asked);
    assert.deepEqual(candidatesOf({ sources: [] }, []), []);
  });

  test('work that was refused for a lost removal is known by its code', () => {
    assert.equal(isRefusedForLost([{ code: null }, { code: 'SOURCE_RETIREMENT_LOST' }]), true);
    assert.equal(isRefusedForLost([{ code: 'SOURCE_NOT_SYNCED' }]), false);
  });

  test('a probe without an answer is told', () => {
    const probe = { ...drive, isProbe: true };
    const unverified = { ...PLAN, refusals: [{ code: 'SOURCE_IDENTITY_UNVERIFIED' }] };
    assert.equal(isProbeUnread(probe, null), true);
    assert.equal(isProbeUnread(probe, unverified), true, 'the history could not be read');
    assert.equal(isProbeUnread(probe, PLAN), false);
  });

  test('lost removals are said once, about one that was lost and not the source that was asked', () => {
    const rows = rowsOf([rowOf(drive, LOST, NOW), null, rowOf({ ...drive, source: 'old' }, LOST, NOW)]);
    assert.deepEqual(
      rows.map((row) => [row.source, row.state]),
      [['docs', 'repair']],
    );
    assert.match(rows[0].note, /“docs”/);
  });

  test('the action is offered on a paused source with something upstream', () => {
    assert.equal(isRemovalOffered({ enabled: false, mode: 'snapshot', plugin: 'google-docs' }), true);
    assert.equal(isRemovalOffered({ enabled: true, mode: 'snapshot', plugin: 'google-docs' }), false);
    assert.equal(isRemovalOffered({ enabled: false, mode: 'working-folder', plugin: 'local-markdown' }), false);
  });

  test('two sources with the name of their plugin are told apart', () => {
    assert.equal(nameWithId({ id: 'drive', displayName: 'Google Docs' }), 'Google Docs (drive)');
    assert.equal(nameWithId({ id: 'drive', displayName: 'drive' }), 'drive');
  });

  test('a source that is out is not listed as paused, also while the settings name it', () => {
    const sources = [listed, { id: 'drive' }, { id: 'docs' }];
    const diagnostics = [{ code: 'SOURCE_RETIRED', severity: 'warning', source: 'drive', message: '' }];
    assert.deepEqual(listedSources({ sources, diagnostics }, new Set(['docs'])), [listed]);
  });
});
