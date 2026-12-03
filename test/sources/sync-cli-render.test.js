import '../isolate-ledger.js';
// `source sync` and preview output for people: a header line, every problem grouped by page with what to
// do; codes, snapshots and the engine's text only with --verbose.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { syncProblems } from '../../dist/sources/sync-problems.js';
import { cliModule } from '../helpers/cli-package.js';

const { canDim, leftOutProblems, problemLines } = await cliModule('render/problems.js');
const { syncLines } = await cliModule('render/sync.js');

const RULES = [{ match: '{*} [{topic}]/lesson/{lang:ru|en}.md', path: '/lessons/ge/{topic}/{lang}', metadata: { lang: '{lang}' } }];
const diagnostic = (code, file, line, message, fix = null, severity = 'error') => ({ code, severity, operation: 'readPage', source: 'lessons', nativeId: null, origin: { kind: 'file', file, line, column: 1 }, message, fix, retryable: false });

const DIAGNOSTICS = [
  diagnostic('CONTENT_IMAGE_NOT_FOUND', 'Кого поливать первым [order]/lesson/ru.md', 12, 'images/order-intro-garden-v2.png does not exist in the Drive folder (names are case-sensitive)'),
  diagnostic('CONTENT_IMAGE_NOT_FOUND', 'Кого поливать первым [order]/lesson/ru.md', 20, 'images/order-ranking--T1.png does not exist in the Drive folder (names are case-sensitive)'),
  diagnostic('SECTION_EMPTY', 'Подкормки [feeding]/lesson/ru.md', 40, 'This section is empty; it is skipped.', null, 'warning'),
  diagnostic('CONTENT_H1_COUNT', 'Подкормки [feeding]/lesson/en.md', 1, 'The page has no `#` heading; it needs exactly one.'),
];

const rejected = {
  site: 'gadget', source: 'lessons', plugin: 'google-drive-markdown', mode: 'snapshot', status: 'rejected', accepted: false,
  code: 'CONTENT_IMAGE_NOT_FOUND', message: '3 problems: …; the new changes were NOT accepted, snapshot ss_0 from 2026-11-15 stays selected',
  attempt: 17, snapshot: null, selected: { snapshot: `ss_${'a'.repeat(32)}`, sequence: 16, selected_at: '2026-11-15T10:00:00.000Z' },
  config_digest: 'd', consistency: null, revision: null, binding: null, items: [], diagnostics: DIAGNOSTICS,
  problems: syncProblems(DIAGNOSTICS, { id: 'lessons', mappings: RULES }),
};
const operation = { state: 'failed', result: { results: [rejected] }, error: null };

test('sync: header, problems grouped by page (pages with errors first, then by file), hints, each code small at the end; no snapshots without --verbose', () => {
  assert.deepEqual(syncLines(operation, undefined, { dim: false }), [
    'Source lessons: new changes not accepted · the previously accepted content stays · preview and published pages unchanged · 3 problems, 1 note',
    '  Кого поливать первым [order]/lesson/ru.md · ru',
    '    ✗ line 12: The picture `order-intro-garden-v2.png` is missing from the folder `images`.  [CONTENT_IMAGE_NOT_FOUND]',
    '      → If you have just copied the files, wait until the upload has finished and update the preview again. Otherwise check the file name: capital and small letters are different.',
    '    ✗ line 20: The picture `order-ranking--T1.png` is missing from the folder `images`.  [CONTENT_IMAGE_NOT_FOUND]',
    '      → If you have just copied the files, wait until the upload has finished and update the preview again. Otherwise check the file name: capital and small letters are different.',
    '  Подкормки [feeding]/lesson/en.md · en',
    '    ✗ line 1: The page has no heading.  [CONTENT_H1_COUNT]',
    '      → Add a line `# Title of the page` before the text.',
    '  Подкормки [feeding]/lesson/ru.md · ru',
    '    ⚠ line 40: An extra `---` line leaves an empty section; it was skipped.  [SECTION_EMPTY]',
    '      → Nothing has to be done. Remove the extra `---` line to make this note go away.',
    'Sync changes neither preview nor live.',
    'Technical details (snapshot, attempt, engine text): --verbose.',
  ]);
});

test('sync --verbose: each problem\'s code and engine text, the attempt, the snapshot that stays selected', () => {
  const lines = syncLines(operation, undefined, { verbose: true, dim: false });
  assert.ok(lines.includes('      engine: The page has no `#` heading; it needs exactly one.'), lines.join('\n'));
  assert.ok(lines.includes('  status rejected (CONTENT_IMAGE_NOT_FOUND), attempt 17'));
  assert.ok(lines.includes(`  selected snapshot ss_${'a'.repeat(32)} (since 2026-11-15T10:00:00.000Z)`));
  assert.ok(!lines.includes('Technical details (snapshot, attempt, engine text): --verbose.'));
});

test('a stored result without `problems` is shown from its diagnostics', () => {
  const { problems: _problems, ...older } = rejected;
  const lines = syncLines({ ...operation, result: { results: [older] } }, undefined, { dim: false });
  assert.equal(lines.filter((line) => line.includes('✗')).length, 3);
});

test('preview: the left-out pages with why, by page title', () => {
  const lines = problemLines(leftOutProblems([
    { page: 'lessons-ge-signals-ru', file: 'lessons/Сигналы [signals]/lesson/ru.md', title: 'Сигналы', lang: 'ru', path: '/lessons/ge/signals/ru', diagnostics: [{ code: 'CONTENT_RAW_HTML', severity: 'error', line: 73, message: 'Raw HTML is not allowed: "<details>".', fix: 'Remove the HTML.' }] },
    { page: null, file: 'lessons/x.md', title: null, lang: null, path: null, diagnostics: [] },
  ]), { indent: '  ' });
  assert.deepEqual(lines, [
    '  lessons/x.md',
    '    ✗ This page was left out of the preview.  [PAGE_LEFT_OUT]',
    '      → Give the file an `id` in its front matter.',
    '  Сигналы · ru  (lessons/Сигналы [signals]/lesson/ru.md)',
    '    ✗ line 73: HTML tags (`<details>`) are not supported.  [CONTENT_RAW_HTML]',
    '      → Write the answer as ordinary text instead, for example `> **Answer:** …`.',
  ]);
});

test('codes are dimmed only on an interactive terminal with colour on', () => {
  const [problem] = syncLines(operation, undefined, { dim: true }).filter((line) => line.includes('✗'));
  assert.ok(problem.endsWith('\x1b[2m[CONTENT_IMAGE_NOT_FOUND]\x1b[22m'), JSON.stringify(problem));
  assert.equal(canDim({ isTTY: true }, {}), true);
  assert.equal(canDim({ isTTY: false }, {}), false);
  assert.equal(canDim({ isTTY: true }, { NO_COLOR: '1' }), false);
  assert.equal(canDim({ isTTY: true }, { TERM: 'dumb' }), false);
});
