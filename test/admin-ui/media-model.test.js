// The rules of the Media screen without a browser: names from files, alt text as rows, what becomes of a file in an
// upload, and what a change is told to be when its answer is lost.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { timeOfRequestId } from '../../dist/catalog/index.js';
import { importSource } from './ts-source.js';

const { ApiError } = await importSource('api/api-error.ts');
const paths = await importSource('screens/media/path-name.ts');
const alts = await importSource('screens/media/alt-rows.ts');
const upload = await importSource('screens/media/upload-rows.ts');
const { newRequestId } = await importSource('screens/media/request-id.ts');
const { notSent, runChange } = await importSource('screens/media/run-change.ts');

test('a request id is one the catalog takes, with the time it was made', () => {
  const now = new Date('2026-01-05T10:20:30.400Z');
  assert.equal(timeOfRequestId(newRequestId(now)), '2026-01-05T10:20:30Z');
  assert.notEqual(newRequestId(now), newRequestId(now));
});

const NAMES = [
  ['Old Harbour é.PNG', 'old-harbour-e'],
  ['IMG_0042.jpeg', 'img_0042'],
  ['_draft--.png', 'draft'],
  ['Знак.png', 'picture'],
  ['a.b.c.webp', 'a-b-c'],
  ['x'.repeat(300), 'x'.repeat(80)],
];
for (const [file, name] of NAMES) {
  test(`the name from ${file.slice(0, 30)} can be used in a path`, () => {
    assert.equal(paths.nameFromFile(file), name);
    assert.equal(paths.pathProblem(paths.nameFromFile(file)), null);
  });
}

test('a path is refused as the server refuses it', async () => {
  const { isPath } = await import('../../dist/catalog/index.js');
  const tried = [
    'a',
    'a/b-c_d/3',
    '',
    'A',
    '/a',
    'a/',
    'a//b',
    '-a',
    'a.png',
    'é',
    'a/'.repeat(10) + 'a',
    'a'.repeat(201),
  ];
  for (const path of tried) assert.equal(paths.pathProblem(path) === null, isPath(path), path);
});

const ALT_EDITS = [
  ['nothing typed on a picture without alt text', null, [['', '']], false, undefined],
  ['a picture said to be decoration', null, [['', '']], true, ''],
  ['a first text', null, [['', 'A boat']], false, 'A boat'],
  ['the same text', 'A boat', [['', 'A boat']], false, undefined],
  [
    'a text for each language',
    'A boat',
    [
      ['en', 'A boat'],
      ['ka', 'ნავი'],
    ],
    false,
    { en: 'A boat', ka: 'ნავი' },
  ],
  [
    'the same languages in another order',
    { en: 'a', ka: 'b' },
    [
      ['ka', 'b'],
      ['en', 'a'],
    ],
    false,
    undefined,
  ],
];
for (const [name, alt, rows, isDecoration, expected] of ALT_EDITS) {
  test(`alt text to save: ${name}`, () => {
    const typed = rows.map(([language, text]) => ({ language, text }));
    assert.deepEqual(alts.altEdit(alt, typed, isDecoration), expected);
  });
}

test('several texts need a language each, and no language twice', () => {
  const problemOf = (...languages) => alts.altProblem(languages.map((language) => ({ language, text: 'x' })));
  assert.equal(problemOf(''), null);
  assert.equal(problemOf('en', 'pt-BR'), null);
  for (const languages of [['en', ''], ['en', 'en'], ['English language']])
    assert.notEqual(problemOf(...languages), null);
});

const stored = (sha256) => ({ sha256, bytes: 3, ext: 'png' });
const file = (name, size = 3) => new File([new Uint8Array(size)], name);
/** Rows read from their files, each with its own hash unless `shas` says otherwise, and with the server's plans. */
function ready(names, { shas = names, plans = {} } = {}) {
  return upload
    .rowsFor(
      names.map((name) => file(name)),
      [],
      1,
    )
    .map((row, i) => ({
      ...row,
      stored: stored(shas[i]),
      progress: { at: 'ready' },
      plan: { path: row.name, outcome: 'new', item: null, problem: null, ...plans[names[i]] },
    }));
}
const kindOf = (rows, at = 0, folder = '') => upload.verdictOf(rows[at], rows, folder).kind;

const PLANS = [
  ['new', {}, 'send', 'send'],
  ['unchanged', { item: { id: 'x', path: 'a' } }, 'here', 'here'],
  ['duplicate', { item: { id: 'x', path: 'b' } }, 'copy', 'send'],
  ['duplicate', { item: null }, 'copy', 'send'],
  ['taken', { item: { id: 'x', path: 'a' } }, 'name', 'name'],
  ['refused', { problem: { code: 'CATALOG_NAME_TAKEN', message: '' } }, 'name', 'name'],
  ['refused', { problem: { code: 'CONTENT_DATA_TOO_LARGE', message: 'Too large' } }, 'refused', 'refused'],
];
for (const [outcome, more, kind, whenKept] of PLANS) {
  test(`${outcome} ${JSON.stringify(more)} is "${kind}", and "${whenKept}" when kept as a separate picture`, () => {
    const rows = ready(['a.png'], { plans: { 'a.png': { outcome, ...more } } });
    assert.equal(kindOf(rows), kind);
    assert.equal(kindOf(rows.map((row) => ({ ...row, isKept: true }))), whenKept);
  });
}

test('files of one upload get names of their own, and the same bytes are sent once', () => {
  const rows = ready(['a.png', 'A.png', 'b.png'], { shas: ['1', '2', '1'] });
  assert.deepEqual(
    rows.map(({ name }) => name),
    ['a', 'a-2', 'b'],
  );
  assert.deepEqual(
    [0, 1, 2].map((at) => kindOf(rows, at)),
    ['send', 'send', 'twin'],
  );
  rows[1] = { ...rows[1], name: 'a' };
  assert.equal(kindOf(rows, 1), 'name', 'two rows with one name');
});

test('another folder asks the server again, and nothing is sent before it answered', () => {
  const rows = ready(['a.png']);
  assert.equal(kindOf(rows, 0, 'ge'), 'checking');
  assert.deepEqual(
    upload.unplanned(rows, 'ge').map(({ key }) => key),
    [1],
  );
  assert.equal(upload.isSendable(rows[0], rows, 'ge'), false);
});

test('a file that is no picture is told without the server', () => {
  for (const [name, size] of [
    ['a.heic', 3],
    ['a', 3],
    ['a.png', 0],
    ['a.png', 64 * 1024 * 1024 + 1],
  ]) {
    assert.notEqual(upload.unusableFile({ name, size }), null, `${name} ${size}`);
  }
  assert.equal(upload.unusableFile({ name: 'A.JPEG', size: 64 * 1024 * 1024 }), null);
});

test('a row that was sent is counted by what became of it', () => {
  const rows = ready(['a.png', 'b.png', 'c.png', 'd.png']);
  rows[0].progress = { at: 'saved', path: 'a' };
  rows[1].progress = { at: 'unknown', message: 'lost' };
  rows[2].progress = { at: 'failed', message: 'refused' };
  rows[3].progress = { at: 'sending' };
  const counts = upload.countsOf(rows, '');
  assert.deepEqual([counts.saved, counts.toSend, counts.copies, counts.problems], [1, 2, 0, 0]);
});

const ITEM = { id: 'as_1', title: 'now' };
const lost = new ApiError(0, { code: 'NETWORK', message: 'gone' });
const refusedAs = (status, code) => new ApiError(status, { code, message: code });
const OUTCOMES = [
  ['an answer', null, null, 'saved'],
  ['a lost answer of a saved change', lost, 'applied', 'saved'],
  ['a lost answer of a change that was void', lost, 'void', 'refused'],
  ['a lost answer nobody knows of', lost, 'unknown', 'unknown'],
  ['a lost answer of a change that waits', lost, 'pending', 'unknown'],
  ['a lost answer, and no answer to the question either', lost, lost, 'unknown'],
  ['a busy catalog that saved it', refusedAs(429, 'CATALOG_BUSY'), 'applied', 'saved'],
  ['storage out of reach', refusedAs(503, 'STORE_UNAVAILABLE'), 'unknown', 'unknown'],
  ['a taken name', refusedAs(409, 'CATALOG_NAME_TAKEN'), 'never asked', 'refused'],
  ['a busy site', refusedAs(429, 'STATE_LOCKED'), 'never asked', 'refused', true],
  ['moved storage', refusedAs(503, 'STORAGE_MOVED'), 'never asked', 'refused', true],
  ['a damaged catalog', refusedAs(500, 'CATALOG_INTEGRITY'), 'never asked', 'refused', false],
];
for (const [name, thrown, asked, kind, retry] of OUTCOMES) {
  test(`${name}: ${kind}`, async () => {
    let questions = 0;
    const outcome = await runChange({
      send: async () => (thrown ? Promise.reject(thrown) : { request: 'r', outcome: 'changed', item: ITEM }),
      ask: async () => {
        questions += 1;
        if (asked instanceof Error) throw asked;
        return { request: 'r', state: asked, reason: null };
      },
      read: async () => ITEM,
    });
    assert.equal(outcome.kind, kind);
    if (kind === 'saved') assert.equal(outcome.item, ITEM);
    if (retry !== undefined) assert.equal(outcome.retry, retry);
    if (asked === null || asked === 'never asked') assert.equal(questions, 0);
  });
}

test('bytes that did not arrive leave no change open', async () => {
  const send = async () => notSent(lost);
  const ask = () => assert.fail('asked about a change that was never sent');
  const outcome = await runChange({ send, ask, read: ask });
  assert.deepEqual([outcome.kind, outcome.retry], ['refused', true]);
});
