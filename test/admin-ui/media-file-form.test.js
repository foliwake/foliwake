// As what a chosen file is added (file-form.ts): the server is asked before the file is read, a format it does not know
// is only downloaded, a refusal of the file is told and one of its path is not; and what a row says of it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { wayOutOf } from '../../dist/files/upload/way-out.js';
import { importSource } from './ts-source.js';

const { downloadForm, judge, refusalWords } = await importSource('screens/media/file-form.ts');
const { heardOf, saidOf } = await importSource('screens/media/row-words.ts');

const file = (name, size = 3) => new File([new Uint8Array(size)], name);

/** A server that knows the formats and takes a recording of at most ten bytes; it keeps every question. */
function server() {
  const asked = [];
  const problemOf = ({ ext, bytes }) => {
    if (ext === 'csv') return { code: 'CATALOG_NAME_TAKEN', message: 'taken' };
    if (ext === 'mp3' && bytes > 10) return { code: 'CONTENT_DATA_TOO_LARGE', message: `Large. ${wayOutOf('.mp3')}` };
    if (['mp3', 'fwdl'].includes(ext)) return null;
    return { code: 'MEDIA_KIND_UNSUPPORTED', message: `Unknown. ${wayOutOf(`.${ext}`)}` };
  };
  const mediaCreatePlan = async (_site, files) => {
    asked.push(files.map((each) => each.file.ext));
    return { files: files.map((each) => ({ outcome: 'new', item: null, problem: problemOf(each.file) })) };
  };
  return { asked, mediaCreatePlan };
}

test('every file has its answer, in their order, from two questions at most', async () => {
  const core = server();
  const names = ['a.pdf', 'b.mp3', 'c.csv', 'README', 'long.mp3', 'd.pdf'];
  const files = names.map((name) => ({ file: file(name, name === 'long.mp3' ? 11 : 3), asDownload: false }));
  assert.deepEqual(await judge(core, 'a', files), [
    { form: { ext: 'fwdl', original: 'pdf' } },
    { form: { ext: 'mp3' } },
    { form: { ext: 'csv' } },
    { form: { ext: 'fwdl', original: 'bin' } },
    { refused: `Large. ${wayOutOf('.mp3')}` },
    { form: { ext: 'fwdl', original: 'pdf' } },
  ]);
  assert.deepEqual(core.asked, [
    ['pdf', 'mp3', 'csv', 'fwdl', 'mp3', 'pdf'],
    ['fwdl', 'fwdl'],
  ]);
});

test('a file that is to be added unchecked is judged as such, before it is read', async () => {
  const core = server();
  const chosen = { file: file('long.mp3', 11), asDownload: true };
  assert.deepEqual(await judge(core, 'a', [chosen]), [{ form: { ext: 'fwdl', original: 'mp3' } }]);
  assert.deepEqual(core.asked, [['fwdl']]);
});

const ORIGINALS = [
  ['Manual.PDF', 'pdf'],
  ['archive.tar.gz', 'gz'],
  ['none', 'bin'],
  ['odd.a-b', 'bin'],
  ['stored.fwdl', 'fwdl'],
];
for (const [name, original] of ORIGINALS) {
  test(`${name} is kept as "${original}"`, () => {
    assert.deepEqual(downloadForm(name), { ext: 'fwdl', original });
  });
}

test('a refusal is told without the words for a program, and offers what they offer', () => {
  assert.deepEqual(refusalWords(`Too large. ${wayOutOf('.mp3')}`), { text: 'Too large.', offersDownload: true });
  assert.deepEqual(refusalWords('The site is busy.'), { text: 'The site is busy.', offersDownload: false });
});

const SEND = { kind: 'send' };
const rowOf = (state, more = {}) => ({
  ...{ file: file('a.zip'), form: { ext: 'fwdl', original: 'zip' }, asDownload: false, leaving: null },
  ...{ state, ...more },
});
const TEXTS = [
  [{ kind: 'ready' }, null, 'New file, only to be downloaded'],
  [{ kind: 'storing' }, null, 'Sending the file…'],
  [{ kind: 'storing' }, 0.29, 'Sending the file… 29%'],
  [{ kind: 'storing' }, 1, 'The server is checking the file…'],
  [{ kind: 'stopped' }, 0, 'New file, only to be downloaded'],
  [{ kind: 'stopped' }, 0.5, 'Stopped at 50%. Upload again to go on from there.'],
  [{ kind: 'refused', message: 'No.' }, 0.5, 'Not saved: No.'],
];
for (const [state, share, text] of TEXTS) {
  test(`a file ${state.kind} at ${share} says "${text}"`, () => {
    assert.equal(saidOf(rowOf(state, { share }), SEND, 'a').text, text);
  });
}

test('what is heard names the file and changes with its state, not with every percent', () => {
  const heard = (share) => heardOf(rowOf({ kind: 'storing' }, { share }), SEND, 'a');
  assert.equal(heard(0.1), 'a.zip: Sending the file…');
  assert.equal(heard(0.6), heard(0.1));
  assert.equal(heard(1), 'a.zip: The server is checking the file…');
});

test('a file that could not be left out says why', () => {
  const row = rowOf({ kind: 'stopped' }, { share: 0.5, leaving: { failed: 'The admin server could not be reached.' } });
  const { tone, text } = saidOf(row, SEND, 'a');
  assert.equal(tone, 'problem');
  assert.match(
    text,
    /^The server still has a part of this file: The admin server could not be reached\. Leave it out again, or keep it\.$/,
  );
});
