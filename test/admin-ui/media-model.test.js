// The rules of the Media screen without a browser: names from files, alt text as rows, what becomes of a file in an
// upload, and what a change is told to be when its answer is lost.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { timeOfRequestId } from '../../dist/catalog/index.js';
import { importSource } from './ts-source.js';

const paths = await importSource('screens/media/path-name.ts');
const alts = await importSource('screens/media/alt-rows.ts');
const upload = await importSource('screens/media/upload-rows.ts');
const { newRequestId } = await importSource('screens/media/request-id.ts');
const { editOf, mergeAgain, mergeWords, altOfDraft, draftOf, takeTheirs } =
  await importSource('screens/media/merge-words.ts');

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

const words = (title, alt, tags = []) => ({ title, alt, tags });
const rowsOf = (...rows) => rows.map(([language, text]) => ({ language, text }));

const ALT_DRAFTS = [
  ['nothing typed on a picture without alt text', null, rowsOf(['', '']), false, null],
  ['a picture said to be decoration', null, rowsOf(['', '']), true, ''],
  ['nothing typed on one whose texts were all taken away', {}, rowsOf(['', '']), false, {}],
  ['a language without a word', null, rowsOf(['en', ' ']), false, null],
  ['a text that was cleared', 'A boat', rowsOf(['', '']), false, {}],
  ['the texts of all languages cleared', { en: 'A', ka: 'B' }, rowsOf(['en', ''], ['ka', '']), false, {}],
  ['decoration taken back without a text', '', rowsOf(['', '']), false, {}],
  [
    'decoration in two languages, left as it is',
    { en: '', ka: '' },
    rowsOf(['en', ''], ['ka', '']),
    true,
    { en: '', ka: '' },
  ],
  ['one of two languages cleared', { en: 'A', ka: 'B' }, rowsOf(['en', 'A'], ['ka', '']), false, { en: 'A', ka: '' }],
  ['a first text', null, rowsOf(['', 'A boat']), false, 'A boat'],
  ['a text for each language', 'A boat', rowsOf(['en', 'A boat'], ['ka', 'ნავი']), false, { en: 'A boat', ka: 'ნავი' }],
];
for (const [name, base, rows, isDecoration, expected] of ALT_DRAFTS) {
  test(`the alt text of a draft: ${name}`, () => {
    assert.deepEqual(altOfDraft(base, { rows, isDecoration }), expected);
  });
}

/** Alt texts two people make of one: [name, base, mine, theirs, merged, languages in conflict]. */
const ALT_MERGES = [
  ['each a language', { en: 'a' }, { en: 'A' }, { en: 'a', ka: 'b' }, { en: 'A', ka: 'b' }, []],
  ['each adds a language', { en: 'a' }, { en: 'a', de: 'c' }, { en: 'a', ka: 'b' }, { en: 'a', ka: 'b', de: 'c' }, []],
  ['one removes, one adds', { en: 'a', de: 'c' }, { en: 'a' }, { en: 'a', de: 'c', ka: 'b' }, { en: 'a', ka: 'b' }, []],
  ['both the same', { en: 'a' }, { en: 'b' }, { en: 'b' }, { en: 'b' }, []],
  ['both one language', { en: 'a' }, { en: 'b' }, { en: 'c' }, { en: 'b' }, ['en']],
  [
    'mine changed what theirs removed',
    { en: 'a', ka: 'b' },
    { en: 'A', ka: 'b' },
    { ka: 'b' },
    { en: 'A', ka: 'b' },
    ['en'],
  ],
  ['theirs only', 'a', 'a', { en: 'a' }, { en: 'a' }, []],
  ['mine a text, theirs decoration', 'a', 'b', '', 'b', ['*']],
  ['mine decoration, theirs a language', { en: 'a' }, '', { en: 'a', ka: 'b' }, '', ['*']],
  ['mine another text, theirs by language', 'a', 'b', { en: 'a', ka: 'c' }, 'b', ['*']],
  ['mine by language, theirs another text', 'a', { en: 'a', ka: 'c' }, 'b', { en: 'a', ka: 'c' }, ['*']],
];
for (const [name, base, mine, theirs, merged, languages] of ALT_MERGES) {
  test(`two people change the alt text, ${name}`, () => {
    const got = mergeWords(words('t', base), draftOf(words('t', mine)), words('t', theirs));
    assert.deepEqual(altOfDraft(theirs, got.draft), merged);
    assert.deepEqual(
      got.conflicts.map(({ field, language }) => [field, language]),
      languages.map((l) => ['alt', l]),
    );
  });
}

test('a merged change of one person never sends a field the other one alone touched', async () => {
  const { editOf } = await importSource('screens/media/merge-words.ts');
  const base = words('t', { en: 'a' }, ['x']);
  const theirs = words('t', { en: 'a', ka: 'b' }, ['x', 'y']);
  const { draft } = mergeWords(base, { ...draftOf(base), title: 'mine' }, theirs);
  assert.deepEqual(editOf(theirs, draft), { title: 'mine' });
});

test('tags are merged as what was added and removed; a title both changed is a conflict', () => {
  const base = words('t', null, ['a', 'b']);
  const got = mergeWords(base, draftOf(words('mine', null, ['b', 'c'])), words('theirs', null, ['a', 'b', 'd', 'd']));
  assert.deepEqual(got.draft.tags, ['b', 'd', 'd', 'c']);
  assert.deepEqual([got.draft.title, got.conflicts], ['mine', [{ field: 'title', language: '', theirs: 'theirs' }]]);
});

test('a conflict nobody decided stays open over a still newer picture, and theirs can be taken', () => {
  const second = words('theirs', { en: 'c' });
  const first = mergeWords(words('t', { en: 'a' }), draftOf(words('mine', { en: 'b' })), second);
  const third = words('theirs', { en: 'd' }, ['new']);
  const again = mergeAgain(second, first.draft, first.conflicts, third);
  assert.deepEqual(again.draft.tags, ['new']);
  assert.deepEqual(again.conflicts.map(({ field, theirs }) => [field, theirs]).sort(), [
    ['alt', 'd'],
    ['title', 'theirs'],
  ]);
  const taken = again.conflicts.reduce((draft, conflict) => takeTheirs(draft, conflict, third), again.draft);
  assert.deepEqual([taken.title, altOfDraft(third.alt, taken)], ['theirs', { en: 'd' }]);
});

test('whatever two people did to the alt text, each answer to the conflicts can be saved', async () => {
  const { altProblem } = await importSource('screens/media/alt-rows.ts');
  const forms = [null, '', 'a', 'b', { en: 'a' }, { en: 'b' }, { en: 'a', ka: 'c' }, { ka: 'c' }];
  for (const base of forms)
    for (const mine of forms)
      for (const [second, third] of forms.flatMap((a) => forms.map((b) => [a, b]))) {
        const first = mergeWords(words('t', base), draftOf(words('t', mine)), words('t', second));
        const later = words('t', third);
        const again = mergeAgain(words('t', second), first.draft, first.conflicts, later);
        const theirs = again.conflicts.reduce((draft, conflict) => takeTheirs(draft, conflict, later), again.draft);
        for (const { rows, isDecoration } of [again.draft, theirs]) {
          const what = JSON.stringify({ base, mine, second, third, rows });
          assert.ok(isDecoration || altProblem(rows) === null, what);
        }
      }
});

test('rows still being typed are never dropped by a change that left the alt text alone', () => {
  const base = words('t', { en: 'a' });
  const typing = { ...draftOf(base), rows: rowsOf(['en', 'a'], ['', '']) };
  assert.deepEqual(mergeWords(base, typing, words('t', { en: 'a' }, ['x'])).draft.rows, typing.rows);
});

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
  ['trashed', { item: { id: 'x', path: 'a' } }, 'name', 'name'],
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

const TWINS = [
  ['a.txt', 'b.csv', { ext: 'txt' }, { ext: 'csv' }, 'send'],
  ['a.txt', 'b.txt', { ext: 'txt' }, { ext: 'txt' }, 'twin'],
  ['a.jpg', 'b.jpeg', { ext: 'jpg' }, { ext: 'jpeg' }, 'twin'],
  ['a.pdf', 'b.bak', { ext: 'fwdl', original: 'pdf' }, { ext: 'fwdl', original: 'bak' }, 'twin'],
];
for (const [first, second, a, b, kind] of TWINS) {
  test(`the same bytes as ${first} and ${second}: the second is "${kind}", as in the catalog`, () => {
    const [one, two] = ready([first, second], { shas: ['1', '1'] });
    const rows = [
      { ...one, stored: { ...one.stored, ...a } },
      { ...two, stored: { ...two.stored, ...b } },
    ];
    assert.equal(kindOf(rows, 1), kind);
  });
}

test('a picture that is only downloaded is called a file', () => {
  const [row] = upload.rowsFor([file('a.png')], [], 1);
  assert.equal(upload.nounOfRow(row), 'picture');
  assert.equal(upload.nounOfRow({ ...row, asDownload: true }), 'file');
});

test('a file of an upload that is no picture is the server’s to judge, but for an empty one', () => {
  const rows = upload.rowsFor([file('a.heic'), file('b.zip', 0), file('c.png', 0)], [], 1);
  assert.deepEqual(
    rows.map(({ unusable }) => unusable),
    [null, 'The file is empty.', 'The file is empty.'],
  );
});

const inState = (row, state, sentPath = row.name) => ({ ...row, state, sentPath });

test('a row that was sent is counted by what became of it', () => {
  const rows = ready(['a.png', 'b.png', 'c.png', 'd.png']);
  const states = [
    { kind: 'saved', item: { path: 'a' } },
    { kind: 'unknown', message: 'lost' },
    { kind: 'refused', message: 'no' },
    { kind: 'sending' },
  ];
  const counts = upload.countsOf(
    rows.map((row, i) => inState(row, states[i])),
    '',
  );
  assert.deepEqual([counts.saved, counts.toSend, counts.copies, counts.problems], [1, 2, 0, 0]);
});

test('a file that could not be left out is not sent, until the person keeps it', () => {
  const [row] = ready(['a.zip']);
  const stopped = { ...inState(row, { kind: 'stopped' }), session: '/up_1' };
  for (const leaving of ['asked', { failed: 'no answer' }]) {
    const left = { ...stopped, leaving };
    assert.equal(upload.isSendable(left, [left], ''), false);
    const { toSend, leaving: count, waiting } = upload.countsOf([left], '');
    assert.deepEqual([toSend, count, waiting], [0, 1, 0]);
  }
  assert.equal(upload.isSendable(stopped, [stopped], ''), true);
});

test('an unknown row keeps the path it was sent with, whatever the folder is now; a refused one moves', () => {
  const [row] = ready(['a.png']);
  assert.equal(upload.pathOf(inState(row, { kind: 'unknown', message: '' }, 'old/a'), 'new'), 'old/a');
  assert.equal(upload.isSendable(inState(row, { kind: 'unknown', message: '' }, 'old/a'), [row], 'new'), true);
  assert.equal(upload.pathOf(inState(row, { kind: 'refused', message: '' }, 'old/a'), 'new'), 'new/a');
});

test('an alt text is missing when nobody gave one, and not when it was saved empty or in one language', () => {
  const rows = [
    [null, 'Missing'],
    [{}, 'Missing'],
    ['', 'Decorative'],
    [{ en: '', ka: '' }, 'Decorative'],
    ['A road', 'Set'],
    [{ en: 'A road', ka: '' }, 'EN'],
  ];
  for (const [alt, label] of rows) {
    assert.equal(alts.altState(alt).label, label);
    assert.equal(alts.isAltMissing(alt), label === 'Missing');
  }
});

const ALTS = {
  null: null,
  'no language': {},
  'a text': 'A road',
  languages: { en: 'A', ka: '' },
  empty: '',
  'two empty': { en: '', ka: '' },
};

test('saving a title or a tag never says anything of the alt text', () => {
  for (const [name, alt] of Object.entries(ALTS)) {
    const item = words('t', alt, ['a']);
    const draft = draftOf(item);
    assert.equal(draft.isDecoration, alts.altState(alt).label === 'Decorative', name);
    assert.deepEqual(editOf(item, { ...draft, title: 'new' }), { title: 'new' }, name);
    assert.deepEqual(editOf(item, { ...draft, tags: [] }), { tags: [] }, name);
  }
});

test('no merge makes a picture decoration that neither person called one', () => {
  for (const base of Object.values(ALTS)) {
    for (const theirs of Object.values(ALTS)) {
      for (const typed of ['', 'Mine', null]) {
        const draft = draftOf(words('t', base));
        const mine = typed === null ? draft : { ...draft, isDecoration: false, rows: rowsOf(['', typed]) };
        const merged = mergeWords(words('t', base), { ...mine, title: 'mine' }, words('t', theirs));
        for (const each of [
          merged.draft,
          ...merged.conflicts.map((c) => takeTheirs(merged.draft, c, words('t', theirs))),
        ]) {
          const saved = { ...words('t', theirs), ...editOf(words('t', theirs), each) };
          const isCalledSo = alts.isDecorative(theirs) || (typed === null && alts.isDecorative(base));
          assert.ok(!alts.isDecorative(saved.alt) || isCalledSo, JSON.stringify({ base, theirs, typed, saved }));
        }
      }
    }
  }
});
