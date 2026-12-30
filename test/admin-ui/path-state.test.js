// The path strip of Pages and Overview (admin-ui/src/screens/path/path-state.ts): the states of design 2026-11-13 §4
// decided from what the screen read — the pending answer, the release view, the jobs — plus the result
// banner's numbers and the self-refresh timing (§6).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { importSource } from './ts-source.js';

const {
  MAX_BACKOFF_MS,
  POLL_MS,
  nextDelay,
  pendingByPage,
  rowCountText,
  sameRefs,
  sourceLabel,
  sourceRows,
  step1,
  step2,
  step3,
  stepTone,
} = await importSource('screens/path/path-state.ts');
const { countLine, nothingToPublish, previewDiffLine, statusLine } = await importSource('screens/path/path-texts.ts');
const { resultSummary } = await importSource('screens/path/result-summary.ts');

const drive = { id: 'lessons', plugin: 'google-drive-markdown', displayName: 'Lessons', enabled: true, mode: 'snapshot', latestAttempt: null };
const counts = (changed = 0, added = 0, removed = 0, unknown = 0) => ({ changed, new: added, removed, unknown });
const answer = (extra = {}) => ({ source: 'lessons', status: 'ok', code: null, reason: null, checkedAt: 'now', retryAfterMs: null, counts: counts(), changes: [], ...extra });
const pendingOf = (...sources) => ({ site: 's', checkedAt: 'now', sources, refs: { preview: 'p1', live: 'l1', selected: { lessons: 'snap1' } }, refsError: null });
const page = (pageId, state = 'changed') => ({ pageId, title: pageId, path: `/${pageId}`, previewPath: `/${pageId}`, livePath: `/${pageId}`, state, selectable: state !== 'same' && state !== 'live-only', source: 'lessons', previewed: true, links: { preview: `https://p/${pageId}`, live: `https://l/${pageId}` }, problem: null });
const view = ({
  pages = [page('a')],
  blocked = [],
  preview = true,
  delivery = null,
  waiting = null,
  dataUpdated = [],
} = {}) => ({
  available: true,
  live: { release: 'l1', generation: 4, at: '2026-11-15T18:40:00Z', code: 'c1', pages: 1, delivery },
  preview: preview ? { release: 'p1', generation: 9, at: '2026-11-16T14:02:00Z', previewed: null, inputs: {}, current: true, code: 'c1', codeCurrent: true, liveChangedSince: false } : null,
  pages,
  leftOut: [],
  selections: {},
  expect: preview ? { preview: 'p1', sources: {} } : null,
  lastAttempt: null,
  blocked,
  waiting,
  dataUpdated,
  links: { mode: 'local-no-password', preview: { base: 'https://p', origin: 'explicit', missing: null }, live: { base: 'https://l', origin: 'explicit', missing: null }, previewPasswordConfigured: false },
});
const input = (extra = {}) => ({ sources: [drive], pending: null, pendingError: null, view: view(), runningPreview: null, runningPublish: null, unusable: false, readFailed: false, ...extra });
const job = (kind, extra = {}) => ({ id: `job_${kind}`, site: 's', kind, sources: [], pages: null, state: 'running', stage: null, cancellable: false, startedAt: '2026-11-16T14:00:00Z', finishedAt: null, code: null, message: '', steps: [], progress: [], result: null, delivery: null, ...extra });

describe('step 1: the source', () => {
  test('first check running: «Checking…», the fetch allowed without a number', () => {
    const one = step1(input());
    assert.equal(one.state, 'checking');
    assert.deepEqual([one.button.label, one.button.disabled, one.button.primary], ['Update preview', false, false]);
  });

  test('no new edits: disabled with the visible reason «No new edits in Drive»', () => {
    const one = step1(input({ pending: pendingOf(answer()) }));
    assert.equal(one.state, 'none');
    assert.deepEqual([one.button.label, one.button.disabled, one.button.reason], ['Update preview', true, 'No new edits in Drive']);
  });

  test('edits waiting: «Update preview (N)» primary, N counts changed + new + removed + unknown, files latest first', () => {
    const changes = [
      { nativeId: 'a', pageId: 'a', path: 'lessons/a.md', kind: 'changed', modifiedAt: '2026-11-16T14:21:00Z', modifiedBy: { name: 'Anna' } },
      { nativeId: 'n', pageId: null, path: 'lessons/n.md', kind: 'new', modifiedAt: '2026-11-16T14:25:00Z', modifiedBy: null },
    ];
    const one = step1(input({ pending: pendingOf(answer({ counts: counts(1, 1, 1, 1), changes })) }));
    assert.equal(one.state, 'pending');
    assert.equal(one.total, 4);
    assert.deepEqual([one.button.label, one.button.primary, one.button.disabled], ['Update preview (4)', true, false]);
    assert.deepEqual(one.files.map((f) => f.nativeId), ['n', 'a']);
    assert.deepEqual([...pendingByPage(pendingOf(answer({ changes }))).keys()], ['a'], 'new files have no page yet');
  });

  test('nothing waits but the preview is outdated (SNAPSHOT_CHANGED from a CLI fetch): «Update preview», fetched elsewhere', () => {
    const one = step1(input({ pending: pendingOf(answer()), view: view({ blocked: [{ code: 'SNAPSHOT_CHANGED', message: 'A newer version of "lessons" was fetched after this preview was prepared.', action: '', evidence: {} }] }) }));
    assert.deepEqual([one.button.kind, one.button.label, one.button.disabled], ['rebuild', 'Update preview', false]);
    assert.equal(one.fetchedElsewhere, true);
  });

  test('only a file in Media or the data of a collection changed: the update is offered and says why', () => {
    const outdated = view({ pages: [page('a', 'same'), page('b', 'same')], dataUpdated: ['a'] });
    const one = step1(input({ pending: pendingOf(answer()), view: outdated }));
    assert.deepEqual([one.state, one.waiting], ['pending', 1]);
    assert.deepEqual([one.button.label, one.button.disabled, one.button.reason], ['Update preview (1)', false, null]);
    assert.equal(statusLine(one, 'Drive'), '1 page waiting: 1 data updated');
  });

  test('whether data changed is not known: the line says so and the update stays allowed', () => {
    const unknown = view({ pages: [page('a', 'same')], dataUpdated: null });
    const { dataUpdated: _, ...ofOlderServer } = unknown;
    const notKnown = 'Whether files in Media or collections changed could not be told.';
    for (const answered of [unknown, ofOlderServer]) {
      const none = step1(input({ pending: pendingOf(answer()), view: answered }));
      assert.deepEqual([none.state, none.waiting, none.dataUpdated], ['none', 0, null]);
      assert.deepEqual([none.button.label, none.button.disabled, none.button.reason], ['Update preview', false, null]);
      assert.equal(statusLine(none, 'Drive'), `No new edits in Drive. ${notKnown}`);
    }
    const some = step1(input({ pending: pendingOf(answer({ counts: counts(1) })), view: unknown }));
    assert.equal(statusLine(some, 'Drive'), `1 page waiting: 1 changed. ${notKnown}`);
    const known = step1(input({ pending: pendingOf(answer()), view: view({ pages: [page('a', 'same')] }) }));
    assert.equal(known.button.disabled, true);
  });

  test('a page with an edit in its source and newer data waits once', () => {
    const changes = [{ nativeId: 'a', pageId: 'a', path: 'a.md', kind: 'changed', modifiedAt: null, modifiedBy: null }];
    const pending = pendingOf(answer({ counts: counts(1), changes }));
    const one = step1(input({ pending, view: view({ dataUpdated: ['a', 'b'] }) }));
    assert.equal(one.waiting, 2);
    assert.equal(statusLine(one, 'Drive'), '2 pages waiting: 1 changed · 1 data updated');
  });

  test('pages fetched but not in the preview (a push or a CLI sync): «N pages waiting», never «No new edits»', () => {
    // The CLI pushed four pages; the source cannot be checked (CLI push), the release view counts them.
    const cliPush = { ...drive, id: 'project', plugin: 'cli-push', displayName: 'Project pages' };
    const unsupported = answer({ source: 'project', status: 'unsupported', code: 'CLI_PUSH' });
    const snapshot = [{ code: 'SNAPSHOT_CHANGED', message: '', action: '', evidence: { source: 'project' } }];
    const fetched = view({ pages: [page('a', 'same')], blocked: snapshot, waiting: { pages: 4, sources: ['project'] } });
    const one = step1(input({ sources: [cliPush], pending: pendingOf(unsupported), view: fetched }));
    assert.deepEqual([one.state, one.fetched, one.waiting], ['pending', 4, 4]);
    assert.deepEqual([one.button.label, one.button.primary, one.button.disabled], ['Update preview (4)', true, false]);
    assert.equal(statusLine(one, 'Project pages'), '4 pages waiting: 4 fetched, not in the preview yet');
    // Card 2 no longer says only «Matches live», card 3 not «nothing to publish».
    assert.equal(previewDiffLine(0, one.waiting), 'Matches live; 4 pages waiting in step 1');
    assert.equal(nothingToPublish(one.waiting), 'Nothing to publish yet: 4 pages wait to be taken into the preview');
    assert.equal(previewDiffLine(2, 4), '2 pages differ from live');
    assert.equal(previewDiffLine(0, 0), 'Matches live');
    assert.equal(nothingToPublish(0), 'Nothing to publish: the preview matches live');
    // Nothing fetched and nothing pending: «No new edits».
    const none = step1(input({ pending: pendingOf(answer()), view: view({ waiting: { pages: 0, sources: [] } }) }));
    assert.deepEqual([none.state, none.waiting, statusLine(none, 'Drive')], ['none', 0, 'No new edits in Drive']);
  });

  test('no preview yet (NO_PREVIEW): «Build first preview», never «Rebuild»', () => {
    const none = view({ preview: false, blocked: [{ code: 'NO_PREVIEW', message: '', action: '', evidence: {} }] });
    const one = step1(input({ pending: pendingOf(answer()), view: none }));
    assert.deepEqual([one.button.kind, one.button.label, one.button.disabled], ['rebuild', 'Build first preview', false]);
  });

  test('a CLI-push source nothing was sent to: the preview waits for `foliwake preview`, with that reason', () => {
    const push = { id: 'content', plugin: 'cli-push', displayName: 'Project pages', enabled: true, mode: 'snapshot', latestAttempt: null, pushed: false };
    const none = view({ preview: false, blocked: [{ code: 'NO_PREVIEW', message: '', action: '', evidence: {} }] });
    const pending = pendingOf(answer({ source: 'content', status: 'unsupported', code: 'CLI_PUSH' }));
    const waiting = step1(input({ sources: [push], pending, view: none }));
    assert.deepEqual([waiting.button.label, waiting.button.disabled], ['Build first preview', true]);
    assert.equal(waiting.button.reason, 'Nothing sent yet: run foliwake preview in the project folder.');
    const sent = step1(input({ sources: [{ ...push, pushed: true }], pending, view: none }));
    assert.deepEqual([sent.button.disabled, sent.button.reason], [false, null]);
    assert.equal(step1(input({ sources: [{ ...push, pushed: false, enabled: false }], pending, view: none })).button.disabled, false, 'a paused source is skipped');
  });

  test('Drive unreachable or access lost: a note, the fetch still allowed (it reports itself)', () => {
    const down = step1(input({ pending: pendingOf(answer({ status: 'unavailable', code: 'SOURCE_UNAVAILABLE', reason: 'timeout' })) }));
    assert.equal(down.state, 'unreachable');
    assert.deepEqual([down.button.disabled, down.notes[0].kind], [false, 'unreachable']);
    const lost = step1(input({ pending: pendingOf(answer({ status: 'unavailable', code: 'SOURCE_FORBIDDEN', reason: 'no access' })) }));
    assert.deepEqual([lost.state, lost.notes[0].kind], ['access', 'access']);
    const failed = step1(input({ pendingError: 'Network error' }));
    assert.equal(failed.state, 'unreachable');
  });

  test('fetch running here: «Fetching…» disabled; a sync elsewhere (pending busy or a running attempt): busy, disabled', () => {
    const running = step1(input({ pending: pendingOf(answer({ counts: counts(2) })), runningPreview: job('preview') }));
    assert.deepEqual([running.state, running.button.disabled], ['running', true]);
    const busy = step1(input({ pending: pendingOf(answer({ status: 'busy', code: 'SOURCE_SYNC_BUSY' })) }));
    assert.deepEqual([busy.state, busy.button.disabled, busy.button.reason], ['busy', true, 'Already being fetched (CLI or another tab)…']);
    assert.equal(step1(input({ sources: [{ ...drive, latestAttempt: { sequence: 3, status: 'running', code: null, finished_at: null, errors: 0 } }] })).state, 'busy');
  });

  test('publishing, a site problem or an unread state disable the fetch with the reason', () => {
    const p = pendingOf(answer({ counts: counts(1) }));
    assert.deepEqual([step1(input({ pending: p, runningPublish: job('publish') })).button.disabled, step1(input({ pending: p, runningPublish: job('publish') })).button.reason], [true, 'A publication is in progress.']);
    assert.equal(step1(input({ pending: p, readFailed: true })).button.reason, 'The site state could not be read.');
    assert.equal(step1(input({ pending: p, unusable: true })).button.disabled, true);
  });

  test('a changed table alone: an edit waits, not a page, and the preview can be updated', () => {
    const table = { nativeId: 'table:data/x.json', pageId: null, path: 'data/x.json', kind: 'changed', modifiedAt: null, modifiedBy: null, table: true };
    const one = step1(input({ pending: pendingOf(answer({ counts: counts(1), changes: [table] })) }));
    assert.deepEqual([one.state, one.tables, one.button.label, one.button.disabled], ['pending', 1, 'Update preview (1)', false]);
    assert.equal(statusLine(one, 'Git'), '1 edit waiting: 1 changed');
  });

  test('a local folder only: unsupported, the fetch allowed', () => {
    const one = step1(input({ sources: [{ ...drive, id: 'local', plugin: 'local-markdown', mode: 'working-folder' }], pending: pendingOf(answer({ source: 'local', status: 'unsupported', code: 'WORKING_FOLDER' })) }));
    assert.deepEqual([one.state, one.button.disabled], ['unsupported', false]);
  });

  test('texts: «N pages waiting», zero parts left out; the label is Google Drive for Drive sources', () => {
    assert.equal(countLine(counts(3, 1, 2)), '6 pages waiting: 3 changed · 1 new · 2 removed');
    assert.equal(countLine(counts(0, 1)), '1 page waiting: 1 new');
    assert.equal(countLine(counts(0, 0, 2)), '2 pages waiting: 2 removed');
    assert.equal(countLine(counts(), 4), '4 pages waiting: 4 fetched, not in the preview yet');
    assert.equal(countLine(counts(1), 2), '3 pages waiting: 1 changed · 2 fetched, not in the preview yet');
    assert.equal(countLine(counts(1, 0, 0, 2)), '3 pages waiting: 1 changed · 2 unchecked');
    assert.equal(countLine(counts()), null);
    assert.deepEqual(sourceLabel([drive]), { long: 'Google Drive', short: 'Drive' });
    assert.deepEqual(sourceLabel([{ ...drive, plugin: 'drupal', displayName: 'CMS' }]), { long: 'CMS', short: 'CMS' });
  });
});

describe('steps 2 and 3: preview and live', () => {
  test('preview: none / ready / outdated / updating; differing pages; code state', () => {
    assert.equal(step2({ view: view({ preview: false }), runningPreview: null }).state, 'none');
    const ready = step2({ view: view({ pages: [page('a'), page('b', 'new'), page('c', 'same')] }), runningPreview: null });
    assert.deepEqual([ready.state, ready.differing, ready.code], ['ready', 2, 'same']);
    const outdated = step2({ view: view({ blocked: [{ code: 'CODE_CHANGED', message: 'The site code changed after this preview was prepared.', action: '', evidence: {} }] }), runningPreview: null });
    assert.deepEqual([outdated.state, outdated.outdated], ['outdated', ['The site code changed after this preview was prepared.']]);
    assert.equal(step2({ view: view(), runningPreview: job('preview') }).state, 'updating');
  });

  test('live: what goes live, nothing to publish, publishing, cache states', () => {
    assert.equal(step3({ view: view(), runningPublish: null, cacheConfigured: true }).next, 1);
    assert.equal(step3({ view: view({ pages: [page('a', 'same')] }), runningPublish: null, cacheConfigured: true }).next, null);
    assert.equal(step3({ view: view(), runningPublish: job('publish'), cacheConfigured: true }).state, 'publishing');
    assert.equal(step3({ view: view(), runningPublish: null, cacheConfigured: true }).livePages, 1, 'the pages live now');
    assert.equal(step3({ view: { ...view(), live: null }, runningPublish: null, cacheConfigured: true }).livePages, null, 'nothing live');
    const delivery = (state) => ({ operation: 'op', state, pending: 0, lastError: null, finalDueAt: null, pendingAll: 0 });
    assert.equal(step3({ view: view({ delivery: delivery('complete') }), runningPublish: null, cacheConfigured: true }).cache, 'complete');
    assert.equal(step3({ view: view({ delivery: delivery('pending') }), runningPublish: null, cacheConfigured: true }).cache, 'pending');
    assert.equal(step3({ view: view({ delivery: delivery('not_required') }), runningPublish: null, cacheConfigured: false }).cache, 'no-cache');
    assert.equal(step3({ view: view(), runningPublish: null, cacheConfigured: true, cachePurgeToken: 'none' }).cache, 'no-token');
  });
});

describe('result banner and self-refresh', () => {
  const done = (changes) => ({ state: 'succeeded', startedAt: '2026-11-16T14:00:00Z', finishedAt: '2026-11-16T14:00:12Z', result: { state: 'committed', siteRelease: 'p2', generation: 10, inputs: null, warnings: [], changes } });
  const none = { changed: [], added: [], removed: [], deferred: [], affected: [] };
  test('exact numbers against the previous preview (or live), what was compared, noop', () => {
    const r = resultSummary(done({ ...none, changed: ['a', 'b'], added: ['c'], deferred: [{ pageId: 'd', file: 'd.md', message: '' }], against: 'preview' }), 3);
    assert.equal(r.title, 'Preview updated in 12 s: 2 changed · 1 added · 0 removed · 1 deferred');
    assert.equal(r.basis, 'Compared with the previous preview.');
    assert.equal(r.mismatch, null, 'pages are not compared with the files the check counted');
    assert.equal(resultSummary(done({ ...none, added: ['a'], against: 'live' }), 0).basis, 'Compared with live: there was no preview before.');
    assert.equal(resultSummary(done({ ...none, changed: ['a'] }), 1).title, 'Preview updated in 12 s: 1 changed · 0 added · 0 removed');
    assert.equal(resultSummary(done({ ...none, changed: ['a'] }), 1).basis, null, 'an older server: no basis');
    const noop = resultSummary(done({ ...none, against: 'preview' }), 0);
    assert.deepEqual([noop.title, noop.noop, noop.mismatch], ['The preview was already up to date', true, null]);
    assert.equal(resultSummary(done(none), 2).mismatch, '2 files looked changed; their contents turned out to be the same as in the preview.');
    assert.equal(resultSummary({ ...done(none), state: 'failed' }, 1), null, 'a failed fetch keeps the existing failure notice');
    assert.equal(resultSummary(done(undefined), 1), null, 'an older server without result.changes');
  });

  test('60 s polls, ×2 backoff to 10 min, never before a rate limit ends; refs compare', () => {
    assert.equal(nextDelay(0, 0), POLL_MS);
    assert.equal(nextDelay(1, 0), 2 * POLL_MS);
    assert.equal(nextDelay(9, 0), MAX_BACKOFF_MS);
    assert.equal(nextDelay(0, 300_000), 300_000);
    const refs = { preview: 'p', live: 'l', selected: { a: '1', b: '2' } };
    assert.equal(sameRefs(refs, { preview: 'p', live: 'l', selected: { b: '2', a: '1' } }), true);
    assert.equal(sameRefs(refs, { ...refs, preview: 'p2' }), false);
    assert.equal(sameRefs(refs, { ...refs, selected: { a: '1', b: '3' } }), false);
  });
});

describe('step 1 with a local folder beside a checked source', () => {
  test('nothing waits in Drive, but a local folder cannot be checked: the fetch stays allowed (not primary)', () => {
    const local = { id: 'content', plugin: 'local-markdown', displayName: 'Content', enabled: true, mode: 'working-folder', latestAttempt: null };
    const one = step1(input({ sources: [drive, local], pending: pendingOf(answer(), answer({ source: 'content', status: 'unsupported', code: 'WORKING_FOLDER' })) }));
    assert.equal(one.state, 'none');
    assert.deepEqual([one.button.disabled, one.button.primary], [false, false]);
    assert.equal(one.notes[0].code, 'WORKING_FOLDER');
  });
});

// The state cluster of each step card (design 2026-11-16 §3): the tone decides its overlay and colour.
describe('stepTone: the tone of each step card', () => {
  test('step 1: edits wait → changed; nothing waits → quiet; a check or fetch runs → running', () => {
    const tone = (one) => stepTone({ step: 1, state: one.state });
    assert.equal(tone(step1(input({ pending: pendingOf(answer({ counts: counts(2) })) }))), 'changed');
    assert.equal(tone(step1(input({ pending: pendingOf(answer()) }))), 'quiet');
    assert.equal(tone(step1(input())), 'running', 'the first check');
    assert.equal(tone(step1(input({ runningPreview: job('preview') }))), 'running');
    assert.equal(stepTone({ step: 1, state: 'unsupported' }), 'quiet');
  });

  test('step 1: an unreachable source warns, a refused one is an error', () => {
    assert.equal(stepTone({ step: 1, state: step1(input({ pending: pendingOf(answer({ status: 'unavailable', code: 'SOURCE_UNAVAILABLE' })) })).state }), 'warning');
    assert.equal(stepTone({ step: 1, state: step1(input({ pending: pendingOf(answer({ status: 'unavailable', code: 'SOURCE_FORBIDDEN' })) })).state }), 'error');
  });

  test('step 2: no preview → empty; pages differ → changed; matches live → quiet; outdated → warning; updating → running', () => {
    const tone = (two) => stepTone({ step: 2, state: two.state, differing: two.differing });
    assert.equal(tone(step2({ view: view({ preview: false }), runningPreview: null })), 'empty');
    assert.equal(tone(step2({ view: view(), runningPreview: null })), 'changed');
    assert.equal(tone(step2({ view: view({ pages: [page('a', 'same')] }), runningPreview: null })), 'quiet');
    assert.equal(tone(step2({ view: view({ blocked: [{ code: 'CODE_CHANGED', message: 'The code changed.' }] }), runningPreview: null })), 'warning');
    assert.equal(tone(step2({ view: view(), runningPreview: job('preview') })), 'running');
  });

  test('step 3: nothing live → empty; publishing → running; the cache decides between ok, waiting and warning', () => {
    assert.equal(stepTone({ step: 3, state: 'none', cache: null }), 'empty');
    assert.equal(stepTone({ step: 3, state: 'publishing', cache: null }), 'running');
    const live = (state) => step3({ view: view({ delivery: { state } }), runningPublish: null, cacheConfigured: true });
    for (const [delivery, expected] of [['complete', 'ok'], ['pending', 'waiting'], ['unknown', 'warning'], ['not_required', 'ok']]) {
      const three = live(delivery);
      assert.equal(stepTone({ step: 3, state: three.state, cache: three.cache }), expected, delivery);
    }
    assert.equal(stepTone({ step: 3, state: 'live', cache: 'no-cache' }), 'ok');
  });
});

describe('card 1 rows: one per source when the strip shows several', () => {
  const git = { id: 'site-git', plugin: 'git-markdown', displayName: 'Site repo', enabled: true, mode: 'snapshot' };
  const cms = { id: 'cms', plugin: 'drupal', displayName: 'CMS', enabled: true, mode: 'snapshot' };
  const rowsOf = (sources, ...answers) => sourceRows(sources, pendingOf(...answers), null);
  const brief = (rows) => rows.map((r) => [r.id, r.state, r.text, r.detail, r.alert]);

  test('one source (Gadget today): no rows, the card stays as it was', () => {
    assert.equal(sourceRows([drive], pendingOf(answer({ counts: counts(2) })), null), null);
    assert.equal(sourceRows([drive, { ...git, enabled: false }], null, null), null, 'a disabled source is not shown');
  });

  test('Drive with edits and Git unreachable: counts per source; the unreachable row is its alert', () => {
    const down = answer({ source: 'site-git', status: 'unavailable', code: 'SOURCE_UNAVAILABLE', reason: 'timeout' });
    const rows = rowsOf([drive, git], answer({ counts: counts(2, 1, 3) }), down);
    assert.deepEqual(brief(rows), [
      ['lessons', 'pending', '2 changed · 1 new · 3 removed', null, false],
      ['site-git', 'unreachable', 'unreachable', 'timeout', true],
    ]);
    assert.deepEqual(rows.map((r) => [r.name, r.plugin, r.mode]), [
      ['Lessons', 'google-drive-markdown', 'snapshot'],
      ['Site repo', 'git-markdown', 'snapshot'],
    ]);
  });

  test('no edits, access lost, busy, local folder and CLI push', () => {
    const folder = { id: 'notes', plugin: 'local-markdown', displayName: 'Notes', enabled: true };
    const push = { id: 'pushed', plugin: 'cli-push', displayName: 'Pushed', enabled: true, mode: 'snapshot' };
    const rows = rowsOf(
      [drive, git, cms, folder, push],
      answer(),
      answer({ source: 'site-git', status: 'unavailable', code: 'SOURCE_FORBIDDEN', reason: 'no access' }),
      answer({ source: 'cms', status: 'busy' }),
      answer({ source: 'notes', status: 'unsupported', code: 'WORKING_FOLDER' }),
      answer({ source: 'pushed', status: 'unsupported', code: 'CLI_PUSH' }),
    );
    assert.deepEqual(brief(rows), [
      ['lessons', 'none', 'no edits', null, false],
      ['site-git', 'access', 'access lost', 'SOURCE_FORBIDDEN', true],
      ['cms', 'busy', 'being fetched…', null, false],
      ['notes', 'unsupported', "can't be checked (local folder)", null, false],
      ['pushed', 'unsupported', "can't be checked (CLI push)", null, false],
    ]);
  });

  test('«checking…» before the first answer; a failed request: unreachable, without a second alert', () => {
    assert.deepEqual(brief(sourceRows([drive, git], null, null)).map((r) => r[1]), ['checking', 'checking']);
    assert.deepEqual(brief(sourceRows([drive, git], null, 'HTTP 502')), [
      ['lessons', 'unreachable', 'unreachable', null, false],
      ['site-git', 'unreachable', 'unreachable', null, false],
    ]);
  });

  test('a source missing from the answer is still checking; files without a checksum are «unchecked»', () => {
    const rows = rowsOf([drive, git], answer({ counts: counts(0, 0, 0, 2) }));
    assert.deepEqual(brief(rows).map((r) => [r[1], r[2]]), [['pending', '2 unchecked'], ['checking', 'checking…']]);
    assert.equal(rowCountText(counts(1, 0, 4)), '1 changed · 4 removed');
  });
});
