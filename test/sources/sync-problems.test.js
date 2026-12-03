// Problems for authors (src/shared/problems.ts, src/sources/sync-problems.ts): every diagnostic of a
// sync as fields (file as the source shows it, page, plain message, hint, code, technical details),
// all of them, never "the first and N more"; source paths are not hidden as `<path>`.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { ruleCoverage, coverageSummary } from '../../dist/core/sources/mappings-coverage.js';
import { AUTHOR_TEXT_CODES, groupProblems, problemCount, problemOf, problemSchema } from '../../dist/shared/problems.js';
import { withoutAbsolutePaths } from '../../dist/shared/without-paths.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { rejectionOf } from '../../dist/sources/job-errors.js';
import { expectedFileNames, syncProblems } from '../../dist/sources/sync-problems.js';
import { NO_PUBLISHED, installPlugins, makeSite, registryOf, removeDir, tempDir } from './helpers.js';

const RULES = [
  { match: 'README.md', ignore: true },
  { match: '{*} [{topic}]/lesson/{lang:ru|en}.md', path: '/lessons/ge/{topic}/{lang}', metadata: { lang: '{lang}' } },
  { match: '{*} [{topic}]/questions.md', path: '/lessons/ge/{topic}/questions', metadata: { title: 'Exam questions', lang: 'ru' } },
];
const source = { id: 'ge', mappings: RULES };
const fileDiagnostic = (code, file, line, message, fix = null, severity = 'error') => ({ code, severity, operation: 'readPage', source: 'ge', nativeId: null, origin: { kind: 'file', file, line, column: 1 }, message, fix, retryable: false });

let deployment;
let registry;
const dirs = [];
before(async () => {
  deployment = await tempDir('problems-plugins');
  registry = await registryOf(await installPlugins(deployment));
});
after(() => Promise.all([deployment, ...dirs].map(removeDir)));

test('a problem is fields: severity, code, file, line, page, url, plain message, hint, technical details, facts', () => {
  const [problem] = syncProblems([fileDiagnostic('CONTENT_IMAGE_NOT_FOUND', 'Кого поливать первым [order]/lesson/ru.md', 12, 'images/order-intro-garden-v2.png does not exist in the Drive folder (names are case-sensitive)', 'Add the image to the folder or correct the reference.')], source);
  assert.deepEqual(problemSchema.parse(problem), problem);
  assert.deepEqual(problem, {
    severity: 'error',
    code: 'CONTENT_IMAGE_NOT_FOUND',
    source: 'ge',
    file: 'Кого поливать первым [order]/lesson/ru.md',
    line: 12,
    page: { title: null, lang: 'ru', path: '/lessons/ge/order/ru' },
    url: null,
    message: 'The picture `order-intro-garden-v2.png` is missing from the folder `images`.',
    hint: 'If you have just copied the files, wait until the upload has finished and update the preview again. Otherwise check the file name: capital and small letters are different.',
    details: 'images/order-intro-garden-v2.png does not exist in the Drive folder (names are case-sensitive) Add the image to the folder or correct the reference.',
    facts: { image: 'images/order-intro-garden-v2.png' },
  });
});

test('the codes of the owner\'s table have plain texts; the engine text stays in details, the code is kept', () => {
  const cases = [
    ['CONTENT_IMAGE_NOT_FOUND', 'Image ./images/a.png was not found.', /picture `a\.png` is missing from the folder `images`/],
    ['SECTION_EMPTY', 'This section is empty; it is skipped.', /empty section; it was skipped/],
    ['CONTENT_H1_COUNT', 'The page has no `#` heading; it needs exactly one.', /no heading/],
    ['CONTENT_H1_COUNT', 'The page has 2 `#` headings; it needs exactly one.', /more than one main heading/],
    ['CONTENT_RAW_HTML', 'Raw HTML is not allowed: "<details><summary>".', /HTML tags \(`<details>`\) are not supported/],
    ['CONTENT_FRONT_MATTER_MISSING', 'The file has no front matter (or its closing `---` line is missing).', /settings block between `---` lines/],
    ['SOURCE_PATH_UNMAPPED', '"x/notes.md" fits no path mapping rule of source "ge".', /not where Foliwake expects it/],
    ['MAPPINGS_RULE_UNUSED', 'Rule 3 ("a.md") fits no document of the source.', /Rule 3 \("a\.md"\) matches no file of the source\./],
  ];
  for (const [code, message, plain] of cases) {
    const problem = problemOf({ code, severity: 'error', file: 'x/notes.md', line: 3, message, fix: 'Engine fix.' });
    assert.equal(problem.code, code);
    assert.match(problem.message, plain, code);
    assert.ok(problem.hint, code);
    assert.ok(problem.details?.startsWith(message), code);
    assert.doesNotMatch(`${problem.message} ${problem.hint}`, /<path>/);
  }
  for (const code of ['CONTENT_IMAGE_NOT_FOUND', 'SECTION_EMPTY', 'CONTENT_H1_COUNT', 'CONTENT_RAW_HTML', 'CONTENT_FRONT_MATTER_MISSING', 'SOURCE_PATH_UNMAPPED', 'MAPPINGS_RULE_UNUSED']) assert.ok(AUTHOR_TEXT_CODES.includes(code), code);
  // A code without a plain text keeps the engine's message and fix; nothing is lost.
  assert.deepEqual(problemOf({ code: 'X_OTHER', severity: 'warning', message: 'm', fix: 'f' }), { severity: 'warning', code: 'X_OTHER', source: null, file: null, line: null, page: null, url: null, message: 'm', hint: 'f', details: null, facts: {} });
});

test('structured fields of the engine (a published path conflict) travel as facts, whatever they are', () => {
  const claimants = [{ file: 'a/ru.md', pageId: 'p1', modifiedAt: '2026-11-15T10:00:00Z' }, { file: 'b/ru.md', pageId: 'p2', modifiedAt: null }];
  const problem = problemOf({ code: 'SOURCE_PUBLISHED_PATH_CONFLICT', severity: 'error', message: 'path /x is claimed twice', fix: 'Rename one.', url: 'https://example.com/x', facts: { path: '/x', claimants } });
  assert.equal(problem.url, 'https://example.com/x');
  assert.deepEqual(problem.facts, { path: '/x', claimants });
  assert.equal(problem.hint, 'Rename one.');
});

test('SOURCE_PATH_UNMAPPED names the files the rules expect', () => {
  assert.deepEqual(expectedFileNames(source), ['lesson/ru.md', 'questions.md']);
  const [problem] = syncProblems([fileDiagnostic('SOURCE_PATH_UNMAPPED', 'Signals [signals]/notes.md', 0, '"Signals [signals]/notes.md" fits no path mapping rule of source "ge".', 'Add a rule for it.')], source);
  assert.equal(problem.line, null);
  assert.match(problem.hint, /Expected file names: `lesson\/ru\.md`, `questions\.md`\./);
  assert.deepEqual(problem.facts.expectedFiles, ['lesson/ru.md', 'questions.md']);
});

test('the rejection names every error, not the first and "N more"; the sync adds "not accepted" once', async () => {
  const errors = [1, 2, 3].map((n) => fileDiagnostic('CONTENT_H1_COUNT', `L${n} [l${n}]/lesson/ru.md`, 1, 'The page has no `#` heading; it needs exactly one.'));
  const rejection = rejectionOf([...errors, fileDiagnostic('SECTION_EMPTY', 'x.md', 2, 'empty', null, 'warning')]);
  assert.equal(rejection.code, 'CONTENT_H1_COUNT');
  assert.doesNotMatch(rejection.message, /more error/);
  for (const n of [1, 2, 3]) assert.match(rejection.message, new RegExp(`L${n} \\[l${n}\\]/lesson/ru\\.md:1`));
  assert.match(rejection.message, /^3 problems: /);

  const dir = await tempDir('problems');
  dirs.push(dir);
  const write = async (file, text) => {
    const absolute = path.join(dir, 'ge', ...file.split('/'));
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, text);
  };
  await write('Полив рассады [seedlings]/lesson/ru.md', '---\nid: seedlings-ru\ntitle: Рассада\n---\n\nNo heading here.\n');
  await write('Подкормки [feeding]/lesson/ru.md', '---\nid: feeding-ru\ntitle: Подкормки\n---\n\nNo heading either.\n');
  await write('Подкормки [feeding]/notes.md', '---\nid: notes\ntitle: Notes\n---\n\n# Notes\n');
  const site = makeSite({ dir, sources: [{ id: 'ge', plugin: 'local-markdown', owns: ['/lessons/ge'], settings: { root: './ge' }, mappings: RULES }], registry });
  const result = await syncSource(site, 'ge', { registry, publishedPages: NO_PUBLISHED });
  assert.equal(result.accepted, false);
  assert.equal(result.message.match(/NOT accepted/gi)?.length, 1, result.message);
  assert.doesNotMatch(result.message, /more error/);
  const problems = syncProblems(result.diagnostics, site.sources[0]);
  const errorsSeen = problems.filter((p) => p.severity === 'error');
  assert.equal(errorsSeen.length, result.diagnostics.filter((d) => d.severity === 'error').length);
  const seen = errorsSeen.map((p) => `${p.file} ${p.code}`);
  for (const expected of ['Подкормки [feeding]/lesson/ru.md CONTENT_H1_COUNT', 'Подкормки [feeding]/notes.md SOURCE_PATH_UNMAPPED', 'Полив рассады [seedlings]/lesson/ru.md CONTENT_H1_COUNT']) assert.ok(seen.includes(expected), `${expected} in ${seen.join(', ')}`);
  const groups = groupProblems(problems);
  assert.deepEqual(groups.map((g) => g.file).sort(), ['Подкормки [feeding]/lesson/ru.md', 'Подкормки [feeding]/notes.md', 'Полив рассады [seedlings]/lesson/ru.md']);
  assert.equal(problemCount(problems), `${errorsSeen.length} problems`);
});

test('free text keeps a source path written after a letter of any script; absolute paths still go', () => {
  const text = 'Полив рассады/1. Очерёдность/lesson/ru.md: no image; state at /srv/foliwake/state, home C:\\Users\\me';
  assert.equal(withoutAbsolutePaths(text), 'Полив рассады/1. Очерёдность/lesson/ru.md: no image; state at <path>, home <path>');
  assert.equal(withoutAbsolutePaths('ქართული/გაკვეთილი/ka.md ok'), 'ქართული/გაკვეთილი/ka.md ok');
});

test('mappings check: an ignore rule is not reported unused against a snapshot (its documents never reach one)', () => {
  const rules = [{ match: '{*}[{topic}]/{lang}.md', path: '/l/{topic}/{lang}' }, { match: 'README.md', ignore: true }, { match: 'gone.md', path: '/gone' }];
  const documents = ['A [a]/ru.md'];
  const snapshot = ruleCoverage(rules, documents, 'ge', { snapshot: true });
  assert.deepEqual(snapshot.diagnostics.map((d) => [d.code, d.field]), [['MAPPINGS_RULE_UNUSED', 'rule 3']]);
  assert.equal(snapshot.rows[1].ignoreNotChecked, true);
  assert.equal(coverageSummary(snapshot.rows), 'rule 1: 1; rule 2: ignore, not checked against the snapshot; rule 3: 0');
  // A working folder holds every file: there an ignore rule that fits nothing is still reported.
  const folder = ruleCoverage(rules, documents, 'ge');
  assert.deepEqual(folder.diagnostics.map((d) => [d.code, d.field]), [['MAPPINGS_RULE_UNUSED', 'rule 2'], ['MAPPINGS_RULE_UNUSED', 'rule 3']]);
});
