// `foliwake drive check` (src/sources/docs-migration/check.ts) on a real lesson (garden_tools/ru) in its
// Google Docs form (lesson-model.ts), read from a file (--input), with the lesson blocks as the site's code:
// a valid document passes with no diagnostics; two paragraphs in a heading field and text in an image field give
// the sync reader's own SOURCE_UNSUPPORTED messages and exit status 1; --save then --diff-against shows the lines
// an edit changed (and nothing for the same document); the snapshot keeps no temporary image URL.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parsePack } from '../../dist/content/pack.js';
import { paragraph, textRun } from '../../dist/sources/docs-migration/docs-json.js';
import { lessonDocument } from '../../dist/sources/docs-migration/lesson-model.js';
import { sourceBlocksOf } from '../../dist/sources/source-blocks.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'src/cli/foliwake.js');
const packText = await readFile(path.join(ROOT, 'test/plugins/google-docs/fixtures/lesson-blocks.json'), 'utf8');
const { pack } = parsePack(packText);
const lessonText = await readFile(path.join(ROOT, 'test/sources/fixtures/docs-lessons/garden_tools.ru.md'), 'utf8');
const LABEL = 'Google Docs document ru (file id doc-1)';

let root;
let codeRoot;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-drive-check-test-'));
  codeRoot = path.join(root, 'code');
  for (const [name, definition] of Object.entries(JSON.parse(packText).blocks)) {
    await mkdir(path.join(codeRoot, 'components', name), { recursive: true });
    await writeFile(path.join(codeRoot, 'components', name, `${name}.json`), JSON.stringify(definition));
  }
  await writeFile(path.join(codeRoot, 'site.yaml'), 'version: 1\nauthoring: blocks-v3\n');
});
after(() => rm(root, { recursive: true, force: true }));

/** The lesson's Google Docs form, as documents.get gives it (named "ru", one tab, images with a contentUri). */
function lessonDoc() {
  const { document } = lessonDocument(lessonText, pack, 'ru');
  const objects = document.tabs[0].documentTab.inlineObjects;
  for (const object of Object.values(objects)) {
    object.inlineObjectProperties.embeddedObject.imageProperties.contentUri = 'https://lh7-rt.googleusercontent.com/x';
  }
  return { ...structuredClone(document), documentId: 'doc-1', revisionId: 'rev-1', title: 'ru' };
}

const textOf = (element) =>
  (element.paragraph?.elements ?? [])
    .map((e) => e.textRun?.content ?? '')
    .join('')
    .trim();

/** The cell of the first block-form row labelled `label`: its first paragraph is the label, the rest the value. */
function fieldCell(document, label) {
  for (const element of document.tabs[0].documentTab.body.content) {
    for (const row of element.table?.tableRows ?? []) {
      const [cell] = row.tableCells;
      if (cell && textOf(cell.content[0]) === label) return cell;
    }
  }
  throw new Error(`no row labelled ${label}`);
}

/** The cell of the first question's prompt: the row under the form's caption «Вопрос» (a heading field). */
function promptCell(document) {
  const table = document.tabs[0].documentTab.body.content.find(
    (element) => element.table && textOf(element.table.tableRows[0].tableCells[0].content[0]) === 'Вопрос',
  );
  return table.table.tableRows[1].tableCells[0];
}

async function check(document, ...extra) {
  const input = path.join(root, `doc-${Math.random().toString(36).slice(2)}.json`);
  await writeFile(input, JSON.stringify(document));
  const args = ['drive', 'check', '--input', input, '--code', codeRoot, ...extra];
  const run = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, FOLIWAKE_CONFIG: '' },
  });
  return { status: run.status, out: run.stdout, err: run.stderr };
}

test('a valid lesson: exit 0, no diagnostics', async () => {
  const run = await check(lessonDoc(), '--json');
  assert.equal(run.status, 0, run.err);
  const result = JSON.parse(run.out);
  assert.equal(result.ok, true);
  assert.equal(result.rejection, null);
  assert.deepEqual(result.now.diagnostics, []);
  assert.deepEqual(result.now.compiled.errors, []);
  const unchecked = result.now.unchecked.map((line) => line.split(':')[0]);
  assert.deepEqual(unchecked, ['credentials', 'the site', 'images', 'rules']);
  assert.match(result.now.markdown, /:::question/);
});

test('two paragraphs in a heading field: the sync reader rejects it with its own message', async () => {
  const document = lessonDoc();
  const prompt = promptCell(document);
  prompt.content.push(paragraph([textRun('Вторая строка вопроса')]));
  const run = await check(document);
  assert.equal(run.status, 1, run.err);
  assert.match(run.out, /^REJECTED: 1 error\(s\)/m);
  const message = `${LABEL}: A heading field holds one paragraph.`;
  assert.ok(run.out.includes(`error SOURCE_UNSUPPORTED (readPage) doc-1 `), run.out);
  assert.ok(run.out.includes(message), run.out);
  assert.ok(run.out.includes('fix: Join the text into one paragraph.'), run.out);
});

test('text in an image field: the image-field message', async () => {
  const document = lessonDoc();
  fieldCell(document, 'Картинки').content.splice(1, 0, paragraph([textRun('ZZIMG02')]));
  const run = await check(document, '--json');
  assert.equal(run.status, 1, run.err);
  const { rejection, now } = JSON.parse(run.out);
  assert.equal(rejection.code, 'SOURCE_UNSUPPORTED');
  const message =
    'An image field holds images, each in its own paragraph, optionally followed by one caption paragraph.';
  assert.ok(rejection.message.endsWith(`${LABEL}: ${message}`), rejection.message);
  assert.equal(now.markdown, null);
  assert.equal(now.problems.length, 1);
  assert.match(now.problems[0], new RegExp(` table row \\d+: ${message.replace(/[.,]/g, '\\$&')}$`));
});

test('--save, then --diff-against: the lines an edit changed; none for the same document', async () => {
  const snapshot = path.join(root, 'before.json');
  const saved = await check(lessonDoc(), '--save', snapshot);
  assert.equal(saved.status, 0, saved.err);
  const text = await readFile(snapshot, 'utf8');
  assert.doesNotMatch(text, /googleusercontent/);
  assert.equal(JSON.parse(text).format, 'foliwake-drive-check/1');

  const same = await check(lessonDoc(), '--diff-against', snapshot);
  assert.equal(same.status, 0, same.err);
  assert.match(same.out, /^Markdown: no changes\.$/m);
  assert.match(same.out, /^Compiled page: the same/m);

  const edited = lessonDoc();
  const prompt = promptCell(edited);
  prompt.content[0].paragraph.elements[0].textRun.content = 'Можно ли идти прямо?\n';
  const changed = await check(edited, '--diff-against', snapshot);
  assert.equal(changed.status, 0, changed.err);
  assert.match(changed.out, /^@@ -\d+,\d+ \+\d+,\d+ @@ slide «Планка поднята — подождите.*» › block question$/m);
  // The converter escapes Markdown punctuation (`\.`, `\?`).
  const lines = changed.out.split('\n');
  assert.ok(lines.includes('-## Вы стоите у развилки дорожек\\. Можно начинать движение\\?'), changed.out);
  assert.ok(lines.includes('+## Можно ли идти прямо\\?'), changed.out);
  assert.match(changed.out, /^Compiled page: changed: \d+ body line\(s\)/m);
});

const RULES = [
  { match: 'drafts/{**}/{*}.md', ignore: true },
  { match: '{topic}/{lesson}/{lang:ru|en}.md', path: '/lessons/{topic}/{lesson}/{lang}', metadata: { lang: '{lang}' } },
];

test('--mappings: an ignore rule skips a broken document; a page rule compiles it at its mapped path', async () => {
  const rules = path.join(root, 'rules.json');
  await writeFile(rules, JSON.stringify(RULES));
  const broken = lessonDoc();
  promptCell(broken).content.push(paragraph([textRun('Вторая строка вопроса')]));
  const skipped = await check(broken, '--mappings', rules, '--source-path', 'drafts/tools/ru');
  assert.equal(skipped.status, 0, skipped.err);
  assert.match(skipped.out, /^SKIPPED: an ignore rule of the source matches drafts\/tools\/ru\.md/m);

  const mapped = await check(lessonDoc(), '--mappings', rules, '--source-path', 'watering/tools/ru', '--json');
  assert.equal(mapped.status, 0, mapped.err);
  const { now } = JSON.parse(mapped.out);
  assert.deepEqual(now.diagnostics, []);
  assert.equal(now.page, 'watering/tools/ru.md');

  const unmapped = await check(lessonDoc(), '--mappings', rules, '--source-path', 'ru', '--json');
  assert.equal(unmapped.status, 1, unmapped.err);
  assert.equal(JSON.parse(unmapped.out).rejection.code, 'SOURCE_PATH_UNMAPPED');
});

test('the compiled pages are not compared when a version has errors', async () => {
  const snapshot = path.join(root, 'broken-before.json');
  const broken = lessonDoc();
  promptCell(broken).content.push(paragraph([textRun('Вторая строка вопроса')]));
  await check(broken, '--save', snapshot);
  const run = await check(lessonDoc(), '--diff-against', snapshot);
  assert.equal(run.status, 0, run.err);
  assert.match(run.out, /^Before: 1 error\(s\); now: 0 error\(s\)\.$/m);
  // The converter keeps the first paragraph of a heading field: the Markdown is the same, the error is gone.
  assert.match(run.out, /^Markdown: no changes\.$/m);
  assert.match(run.out, /^Compiled page: not compared \(a version was not compiled\)\.$/m);
});

test('a snapshot keeps no image URL, positioned objects and child tabs too', async () => {
  const document = lessonDoc();
  const uri = 'https://lh7-rt.googleusercontent.com/positioned';
  const image = { positionedObjectProperties: { embeddedObject: { imageProperties: { contentUri: uri } } } };
  document.tabs[0].documentTab.positionedObjects = { 'kix.p1': image };
  document.tabs[0].childTabs = [{ documentTab: { inlineObjects: { 'kix.c1': image } } }];
  const snapshot = path.join(root, 'urls.json');
  await check(document, '--save', snapshot);
  assert.doesNotMatch(await readFile(snapshot, 'utf8'), /googleusercontent/);
  const run = await check(JSON.parse(await readFile(snapshot, 'utf8')), '--images');
  assert.equal(run.status, 2);
  assert.match(run.err, /--images needs the document as Google gives it/);
});

test('a page path that leaves the source is refused, nothing written outside', async () => {
  const outside = path.join(root, 'victim.md');
  const byPath = await check(lessonDoc(), '--source-path', '../victim');
  assert.equal(byPath.status, 2);
  assert.match(byPath.err, /--source-path "\.\.\/victim" is not a path of folder and file names/);
  const byTitle = await check({ ...lessonDoc(), title: '../../victim' });
  assert.equal(byTitle.status, 2);
  assert.match(byTitle.err, /the document title \(give --source-path\)/);
  await assert.rejects(readFile(outside), { code: 'ENOENT' });
});

test('--mappings: the rules line leaves the "not checked" list', async () => {
  const rules = path.join(root, 'rules-unchecked.json');
  await writeFile(rules, JSON.stringify(RULES));
  const run = await check(lessonDoc(), '--mappings', rules, '--source-path', 'watering/tools/ru');
  assert.equal(run.status, 0, run.err);
  assert.match(run.out, /^not checked: credentials: /m);
  assert.match(run.out, /^not checked: the site: /m);
  assert.match(run.out, /^not checked: images: /m);
  assert.doesNotMatch(run.out, /^not checked: rules: /m);
});

test("a document path the engine refuses (a drive letter) is the sync's SOURCE_INVALID_OUTPUT", async () => {
  const run = await check({ ...lessonDoc(), title: 'C:lesson' }, '--json');
  assert.equal(run.status, 1, run.err);
  const { rejection } = JSON.parse(run.out);
  assert.equal(rejection.code, 'SOURCE_INVALID_OUTPUT');
  assert.match(
    rejection.message,
    /document path "C:lesson\.md" is absolute, escapes the source or names a hidden file/,
  );
});

test('mapping messages name the source as the mappings file or --source-id does', async () => {
  const rules = path.join(root, 'source.json');
  await writeFile(rules, JSON.stringify({ id: 'lessons-docs', mappings: RULES }));
  const run = await check(lessonDoc(), '--mappings', rules, '--source-path', 'ru', '--json');
  assert.equal(run.status, 1, run.err);
  assert.match(JSON.parse(run.out).rejection.message, /source "lessons-docs"/);
  const named = await check(lessonDoc(), '--mappings', rules, '--source-path', 'ru', '--source-id', 'other', '--json');
  assert.match(JSON.parse(named.out).rejection.message, /source "other"/);
});

test('a document path longer than the reader reads is its SOURCE_LIMIT_EXCEEDED', async () => {
  const deep = Array.from({ length: 120 }, (_, i) => `folder${i}`).join('/');
  const run = await check(lessonDoc(), '--source-path', `${deep}/ru`, '--json');
  assert.equal(run.status, 1, run.err);
  const { rejection } = JSON.parse(run.out);
  assert.equal(rejection.code, 'SOURCE_LIMIT_EXCEEDED');
  assert.match(rejection.message, /the Drive path of a Google Docs document is longer than 1000 characters/);
});

test('a hidden name on the path: skipped as a sync lists it, before any image is downloaded', async () => {
  const broken = lessonDoc();
  promptCell(broken).content.push(paragraph([textRun('Вторая строка вопроса')]));
  const byTitle = await check({ ...broken, title: '.lesson' }, '--images');
  assert.equal(byTitle.status, 0, byTitle.err);
  assert.match(byTitle.out, /^SKIPPED: a name on the path \.lesson\.md starts with "\."; a sync does not list it\.$/m);
  const byFolder = await check(broken, '--source-path', 'watering/.drafts/ru', '--json');
  assert.equal(byFolder.status, 0, byFolder.err);
  const { ok, now } = JSON.parse(byFolder.out);
  assert.equal(ok, true);
  assert.equal(now.hidden, true);
  assert.deepEqual(now.diagnostics, []);
});

test('a path too long for the listing: its error and origin, before any image is downloaded', async () => {
  // The document's own path fits (998 characters), its page file (.md) does not: a sync names the document.
  const name = 'x'.repeat(998);
  const run = await check(lessonDoc(), '--source-path', name, '--images', '--json');
  assert.equal(run.status, 1, run.err);
  const { rejection, now } = JSON.parse(run.out);
  assert.equal(rejection.code, 'SOURCE_LIMIT_EXCEEDED');
  assert.equal(now.diagnostics.length, 1);
  assert.ok(now.diagnostics[0].text.startsWith(`${name}:1: `), now.diagnostics[0].text);
});

test('the subfolder is part of the Drive path: in messages and in the length check', async () => {
  const broken = lessonDoc();
  promptCell(broken).content.push(paragraph([textRun('Вторая строка вопроса')]));
  const named = await check(broken, '--subfolder', 'lessons/2026', '--json');
  assert.equal(named.status, 1, named.err);
  const label = 'Google Docs document lessons/2026/ru (file id doc-1)';
  assert.ok(JSON.parse(named.out).rejection.message.includes(`${label}: `), named.out);

  const source = path.join(root, 'source-subfolder.json');
  const settings = { folderId: 'f', subfolder: `/${'s'.repeat(997)}/` };
  await writeFile(source, JSON.stringify({ id: 'lessons-docs', settings, mappings: RULES }));
  const long = await check(lessonDoc(), '--mappings', source, '--source-path', 'watering/tools/ru', '--json');
  assert.equal(long.status, 1, long.err);
  assert.equal(JSON.parse(long.out).rejection.code, 'SOURCE_LIMIT_EXCEEDED');

  const bad = await check(lessonDoc(), '--subfolder', 'a/../b');
  assert.equal(bad.status, 2);
  assert.match(bad.err, /--subfolder "a\/\.\.\/b" is not a folder path inside the Drive folder/);
});

test('two images with the same bytes keep their own object IDs in the compared Markdown', async () => {
  const plugin = await import('@foliwake/google-drive-markdown/doc-check');
  const document = lessonDoc();
  const objectIds = plugin.usableImages(document);
  assert.ok(objectIds.length >= 2, 'the lesson has two images');
  const images = new Map(objectIds.map((objectId) => [objectId, { name: 'same-bytes.png' }]));
  const input = { document, shown: 'ru', path: 'ru.md', subfolder: '', images, blocks: sourceBlocksOf(pack) };
  const read = plugin.checkDocument({ ...input, authoringDefault: 'blocks-v3', siteHosts: [], maxPageBytes: 1e7 });
  for (const objectId of objectIds) assert.ok(read.comparable.includes(`doc-media/${objectId}`), objectId);
  assert.doesNotMatch(read.comparable, /same-bytes\.png/);
});

test('--save to the file --diff-against reads: the «before» is read first', async () => {
  const snapshot = path.join(root, 'same-file.json');
  await check(lessonDoc(), '--save', snapshot);
  const edited = lessonDoc();
  promptCell(edited).content[0].paragraph.elements[0].textRun.content = 'Можно ли идти прямо?\n';
  const run = await check(edited, '--diff-against', snapshot, '--save', snapshot);
  assert.equal(run.status, 0, run.err);
  assert.ok(run.out.split('\n').includes('+## Можно ли идти прямо\\?'), run.out);
  const again = await check(edited, '--diff-against', snapshot);
  assert.match(again.out, /^Markdown: no changes\.$/m);
});
