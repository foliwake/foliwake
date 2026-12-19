// `foliwake drive to-docs` (src/sources/docs-migration): two whole real lessons (garden_tools/ru,
// plant_watering/ru, as they are in the Gadget Drive folder) written in the Google Docs block-table convention
// and read back by the converter compile to the same page; a Word file is written; with --upload (fake Google:
// the converted document is the one the tool wrote) the real document is checked again and --commit moves the
// Markdown file out of the source folder; a difference or a lesson the convention cannot carry stops the run.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import sharp from 'sharp';

import { parsePack } from '../../dist/content/pack.js';
import { lessonDocument } from '../../dist/sources/docs-migration/lesson-model.js';
import { toDocs } from '../../dist/sources/docs-migration/to-docs.js';
import { reportLines } from '../../dist/sources/docs-migration/report.js';
import { documentVersion, typedDocument } from '../../dist/sources/docs-migration/versions.js';
import { FakeDoc } from './docs-fake-api.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => readFile(path.join(here, 'fixtures', 'docs-lessons', name), 'utf8');
const packText = await readFile(path.join(here, '..', 'plugins', 'google-docs', 'fixtures', 'lesson-blocks.json'), 'utf8');
const { pack } = parsePack(packText);

let root;
let codeRoot;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-to-docs-test-'));
  codeRoot = path.join(root, 'code');
  for (const [name, definition] of Object.entries(JSON.parse(packText).blocks)) {
    await mkdir(path.join(codeRoot, 'components', name), { recursive: true });
    await writeFile(path.join(codeRoot, 'components', name, `${name}.json`), JSON.stringify(definition));
  }
  await writeFile(path.join(codeRoot, 'site.yaml'), 'version: 1\nauthoring: blocks-v3\n');
});
after(() => rm(root, { recursive: true, force: true }));

/** A lesson folder as Drive for desktop shows it: lesson/ru.md and images/ with one distinct PNG per name. */
async function lessonFolder(name, text) {
  const folder = path.join(root, 'Georgia', name);
  await mkdir(path.join(folder, 'lesson'), { recursive: true });
  await mkdir(path.join(folder, 'images'), { recursive: true });
  const names = [...new Set([...text.matchAll(/\.\.\/images\/([^)"\s]+)/g)].map((m) => m[1]))];
  for (const [i, image] of names.entries()) {
    const background = { r: (37 * i) % 256, g: 200, b: (91 * i) % 256 };
    await writeFile(path.join(folder, 'images', image), await sharp({ create: { width: 4 + i, height: 3, channels: 3, background } }).png().toBuffer());
  }
  const file = path.join(folder, 'lesson', 'ru.md');
  await writeFile(file, text);
  return file;
}

const run = (file, extra = {}) =>
  toDocs({ file, codeRoot, out: path.join(root, 'out', `${path.basename(path.dirname(path.dirname(file)))}.docx`), upload: null, documentId: null, acceptDiff: false, archive: null, log: () => {}, ...extra });

/**
 * A fake Google: the upload answers a document ID, documents.get the document the tool wrote (`edit` may change
 * it) with its indexes and named ranges, batchUpdate stamps them (docs-fake-api.js), and each picture its file's
 * bytes (`picture` may re-encode or change them, as Google's import does). The document is the form the tool
 * writes by default (answer IDs the text would not give typed), or with `stamped` the bare form --stamp-ids
 * uploads.
 */
async function fakeGoogle(file, text, edit = (doc) => doc, picture = async (bytes) => bytes, { stamped = false } = {}) {
  const model = lessonDocument(text, pack, 'ru');
  const doc = new FakeDoc(stamped ? model.document : await typedForm(file, model));
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET' });
    if (url.startsWith('https://www.googleapis.com/upload/drive/v3/files')) {
      return Response.json({ id: 'docUploaded000001', name: 'ru', mimeType: 'application/vnd.google-apps.document' });
    }
    if (url === 'https://docs.googleapis.com/v1/documents/docUploaded000001:batchUpdate') return doc.batchUpdate(JSON.parse(init.body));
    if (url.startsWith('https://docs.googleapis.com/v1/documents/docUploaded000001')) return Response.json(edit(doc.json()));
    const image = model.images.find((i) => url.endsWith(i.objectId));
    if (image) return new Response(await picture(await readFile(path.resolve(path.dirname(file), image.url)), image.objectId));
    return new Response('not found', { status: 404 });
  };
  return { fetchImpl, calls, doc, authorizeImpl: async () => 'ya29.fake-owner-token' };
}

/** The document as `drive to-docs` writes it without --stamp-ids (versions.ts typedDocument). */
async function typedForm(file, model) {
  const images = new Map();
  for (const image of model.images)
    images.set(image.objectId, new Uint8Array(await readFile(path.resolve(path.dirname(file), image.url))));
  const site = { pack, authoringDefault: 'blocks-v3', title: 'ru' };
  const typed = await typedDocument(model.document, model.ids, images, site);
  assert.equal(typed.problem, null);
  return typed.document;
}

describe('foliwake drive to-docs', () => {
  for (const lesson of ['garden_tools.ru.md', 'plant_watering.ru.md']) {
    test(`${lesson}: the document compiles to the same page; a Word file is written (dry run)`, async () => {
      const file = await lessonFolder(lesson.split('.')[0], await fixture(lesson));
      const report = await run(file);
      assert.deepEqual(report.problems, []);
      assert.deepEqual(report.local, [], reportLines(report).join('\n'));
      const docx = await readFile(report.docx);
      assert.equal(docx.subarray(0, 2).toString(), 'PK', 'a zip (Word) file');
      assert.equal(report.remote, null);
      await access(file);
    });
  }

  test('--upload: no named range; slides get slugs (noted), meaningful answer IDs are typed; one upload, no write', async () => {
    const text = await fixture('garden_tools.ru.md');
    const file = await lessonFolder('upload_typed_case', text);
    const google = await fakeGoogle(file, text);
    const upload = { folderId: '1k_GJBmFUbwOzINMD8VMWdzq0-TegtrnE', client: { clientId: 'client', clientSecret: null } };
    const report = await run(file, { upload, fetchImpl: google.fetchImpl, authorizeImpl: google.authorizeImpl });
    assert.deepEqual(report.problems, []);
    assert.deepEqual(report.local, []);
    assert.deepEqual(report.remote, []);
    assert.equal(report.stamped, null);
    assert.ok(report.notes.remote.some((n) => n.kind === 'heading-id' && /id="planka-podnyata-podozhdite"/.test(n.document)));
    const body = JSON.stringify(google.doc.json().tabs[0].documentTab.body);
    assert.deepEqual([...new Set(body.match(/\{#[^}]*\}/g))].sort(), ['{#left}', '{#none}', '{#right}', '{#straight}', '{#uturn}']);
    assert.equal(google.calls.filter((c) => c.url.endsWith(':batchUpdate')).length, 0, 'nothing to stamp');
  });

  test('--stamp-ids --upload: the IDs are stamped as named ranges; --commit moves the Markdown file out of the source', async () => {
    const text = await fixture('garden_tools.ru.md');
    const file = await lessonFolder('upload_case', text);
    const google = await fakeGoogle(file, text, undefined, undefined, { stamped: true });
    const archive = path.join(root, 'archive', 'upload_case', 'lesson');
    const upload = { folderId: '1k_GJBmFUbwOzINMD8VMWdzq0-TegtrnE', client: { clientId: 'client', clientSecret: null } };
    const report = await run(file, { stampIds: true, upload, archive, fetchImpl: google.fetchImpl, authorizeImpl: google.authorizeImpl });
    assert.deepEqual(report.problems, []);
    assert.deepEqual(report.remote, []);
    assert.equal(report.documentId, 'docUploaded000001');
    assert.equal(report.archived, path.join(archive, 'ru.md'));
    assert.equal(await readFile(report.archived, 'utf8'), text);
    await assert.rejects(access(file), { code: 'ENOENT' });
    assert.equal(google.calls.filter((c) => c.url.includes('/upload/drive/v3/files')).length, 1, 'one upload');
    // The IDs are invisible: no {#…} in the document, every slide and answer ID stamped as a named range.
    const served = google.doc.json();
    assert.doesNotMatch(JSON.stringify(served.tabs[0].documentTab.body), /\{#/);
    const names = Object.keys(served.tabs[0].documentTab.namedRanges);
    assert.ok(names.includes('fw1:slide:intro') && names.includes('fw1:opt:straight'), names.join(' '));
    assert.equal(report.stamped, google.doc.requests.length);
    assert.equal(google.calls.filter((c) => c.url.endsWith(':batchUpdate')).length, 1, 'one batchUpdate');
    assert.match(reportLines(report).join('\n'), /IDs stamped on the uploaded document \(invisible named ranges\): \d+\./);
    assert.equal(report.revisionId, 'rev2', 'the revision after stamping, not the one read before');
  });

  test('--stamp-ids --doc on a document already stamped: nothing to stamp, no write', async () => {
    const text = await fixture('garden_tools.ru.md');
    const file = await lessonFolder('restamp_case', text);
    const google = await fakeGoogle(file, text, undefined, undefined, { stamped: true });
    const upload = { folderId: '1k_GJBmFUbwOzINMD8VMWdzq0-TegtrnE', client: { clientId: 'client', clientSecret: null } };
    const first = await run(file, { stampIds: true, upload, fetchImpl: google.fetchImpl, authorizeImpl: google.authorizeImpl });
    assert.ok(first.stamped > 0);
    const again = await run(file, { stampIds: true, upload, documentId: 'docUploaded000001', fetchImpl: google.fetchImpl, authorizeImpl: google.authorizeImpl });
    assert.deepEqual([again.problems, again.remote, again.stamped], [[], [], 0]);
    assert.equal(google.calls.filter((c) => c.url.endsWith(':batchUpdate')).length, 1);
  });

  test('--stamp-ids: the document changed between reading and stamping: Google refuses the revision, nothing is stamped', async () => {
    const text = await fixture('garden_tools.ru.md');
    const file = await lessonFolder('revision_case', text);
    const google = await fakeGoogle(file, text, undefined, undefined, { stamped: true });
    google.doc.revision = 7;
    const json = google.doc.json.bind(google.doc);
    google.doc.json = () => ({ ...json(), revisionId: 'rev6' });
    const upload = { folderId: '1k_GJBmFUbwOzINMD8VMWdzq0-TegtrnE', client: { clientId: 'client', clientSecret: null } };
    await assert.rejects(run(file, { stampIds: true, upload, fetchImpl: google.fetchImpl, authorizeImpl: google.authorizeImpl }), /HTTP 400.*changed since it was read/);
    assert.equal(google.doc.requests.length, 0);
  });

  test('a document that compiles differently: listed, and the Markdown file stays', async () => {
    const text = await fixture('plant_watering.ru.md');
    const file = await lessonFolder('diff_case', text);
    const google = await fakeGoogle(file, text, (doc) => {
      const run0 = doc.tabs[0].documentTab.body.content.find((e) => e.paragraph?.paragraphStyle.namedStyleType === 'NORMAL_TEXT');
      run0.paragraph.elements[0].textRun.content = `Изменено. ${run0.paragraph.elements[0].textRun.content}`;
      return doc;
    });
    const upload = { folderId: '1k_GJBmFUbwOzINMD8VMWdzq0-TegtrnE', client: { clientId: 'client', clientSecret: null } };
    const report = await run(file, { upload, archive: path.join(root, 'archive', 'diff_case'), fetchImpl: google.fetchImpl, authorizeImpl: google.authorizeImpl });
    assert.equal(report.remote.length, 1);
    assert.equal(report.remote[0].field, 'body');
    assert.match(report.remote[0].document, /Изменено/);
    assert.equal(report.archived, null);
    await access(file);
    assert.match(reportLines(report).join('\n'), /the pages differ/);
  });

  test('pictures Google re-encoded (other bytes, the same pixels) are the same page, noted in the report', async () => {
    const text = await fixture('garden_tools.ru.md');
    const file = await lessonFolder('reencoded_case', text);
    const reencode = async (bytes) => sharp(bytes).png({ compressionLevel: 0, palette: false }).withMetadata({ density: 300 }).toBuffer();
    const google = await fakeGoogle(file, text, (doc) => doc, reencode);
    const saved = path.join(root, 'saved-images');
    const upload = { folderId: '1k_GJBmFUbwOzINMD8VMWdzq0-TegtrnE', client: { clientId: 'client', clientSecret: null } };
    const report = await run(file, { upload, saveImages: saved, fetchImpl: google.fetchImpl, authorizeImpl: google.authorizeImpl });
    assert.deepEqual(report.problems, []);
    assert.deepEqual(report.remote, []);
    assert.ok(report.pictures.remote.length > 0);
    assert.ok(report.pictures.remote.every((p) => p.detail === 'pixels identical' && p.markdown !== p.document));
    const pairs = report.pictures.remote.map((p) => `${p.markdown}>${p.document}`);
    assert.equal(new Set(pairs).size, pairs.length, 'each picture once, though src and srcset name it several times');
    const distinct = new Set((text.match(/\.\.\/images\/[^)"\s]+/g) ?? [])).size;
    assert.equal(pairs.length, distinct);
    const lines = reportLines(report).join('\n');
    assert.match(lines, new RegExp(`\\n${distinct} distinct pictures were re-encoded`));
    assert.equal(lines.split('\n').filter((l) => /^ {2}body line \d+: sha256-/.test(l)).length, distinct);
    assert.match(lines, /Uploaded document docUploaded000001: the same page\./);
    assert.match(lines, /re-encoded by Google: the same picture, other bytes\. The page will publish the document's bytes/);
    await access(path.join(saved, 'kix.image1.png'));
  });

  test('a visibly changed picture and an edited paragraph: every difference is listed', async () => {
    const text = await fixture('garden_tools.ru.md');
    const file = await lessonFolder('changed_case', text);
    const edit = (doc) => {
      const paragraphs = doc.tabs[0].documentTab.body.content.filter((e) => e.paragraph?.paragraphStyle.namedStyleType === 'NORMAL_TEXT' && e.paragraph.elements[0]?.textRun?.content.length > 20);
      for (const p of paragraphs.slice(0, 2)) p.paragraph.elements[0].textRun.content = `Изменено. ${p.paragraph.elements[0].textRun.content}`;
      return doc;
    };
    const changed = async (bytes, objectId) => (objectId === 'kix.image1' ? sharp(bytes).negate({ alpha: false }).png().toBuffer() : bytes);
    const google = await fakeGoogle(file, text, edit, changed);
    const upload = { folderId: '1k_GJBmFUbwOzINMD8VMWdzq0-TegtrnE', client: { clientId: 'client', clientSecret: null } };
    const report = await run(file, { upload, fetchImpl: google.fetchImpl, authorizeImpl: google.authorizeImpl });
    assert.equal(report.remote.length, 3, JSON.stringify(report.remote));
    const picture = report.remote.find((d) => d.pictures);
    assert.match(picture.pictures, /picture 1: a different picture \(PSNR/);
    assert.equal(report.remote.filter((d) => /Изменено/.test(d.document)).length, 2);
    assert.match(reportLines(report).join('\n'), /the pages differ in 3 places\./);
  });

  test('pictures inside the text of block fields are inline pictures in the document, read back the same', async () => {
    const tag = (code) => `![tag:${code}](../images/tag-${code.replace('.', '-')}.png)`;
    const text = [
      '---\ntitle: Этикетки\n---\n# Этикетки',
      '## Главная грядка {#main}',
      `:::note\n\nЭтикетка ${tag('2.1')} — главная грядка.\n\n:::`,
      `:::goals\n\n- Найти ${tag('2.1')}\n- Подвязать\n\n:::`,
      ':::question\n\n## Что подвязывать?',
      `- [x] Тот куст, у которого ${tag('2.4')} {#a1}\n  > Этикетка ${tag('2.4')} требует подвязки.\n- [ ] Ничего {#a2}`,
      `> Так сказано на ${tag('2.4')}.\n\n:::\n`,
    ].join('\n\n');
    const file = await lessonFolder('inline_tags_case', text);
    const report = await run(file);
    assert.deepEqual(report.problems, []);
    assert.deepEqual(report.local, [], reportLines(report).join('\n'));
    assert.equal(lessonDocument(text, pack, 'ru').images.length, 5, 'each picture is inserted where it stands');
  });

  test('a lesson the convention cannot carry stops before any file is written', async () => {
    const text = '---\ntitle: Урок\nfree: true\n---\n# Урок\n\n```\ncode\n```\n\n> - a list in a quote\n';
    const file = await lessonFolder('problem_case', text);
    const report = await run(file);
    assert.equal(report.docx, null);
    assert.ok(report.problems.some((p) => /"free" is not one line of text/.test(p)));
    assert.ok(report.problems.some((p) => /a code outside blocks/.test(p)));
    assert.ok(report.problems.some((p) => /a list inside a quote/.test(p)));
  });

  test('--archive inside the lesson folder is refused', async () => {
    const text = await fixture('garden_tools.ru.md');
    const file = await lessonFolder('archive_case', text);
    const google = await fakeGoogle(file, text);
    const upload = { folderId: '1k_GJBmFUbwOzINMD8VMWdzq0-TegtrnE', client: { clientId: 'client', clientSecret: null } };
    const inside = path.join(path.dirname(path.dirname(file)), 'old');
    await assert.rejects(run(file, { upload, archive: inside, fetchImpl: google.fetchImpl, authorizeImpl: google.authorizeImpl }), /inside the lesson's folder/);
    await access(file);
  });
});

// Blocks with several heading fields (the lessons site's `dsl`: button h3, alt h2, after h4; its `question`:
// prompt h2, scheme h3, option-drawings h4): every heading field but the block's first is written under its label,
// so the reader does not take it for the first heading field not yet given (seen in practice: «Описание для
// чтения с экрана» came back as «Надпись на кнопке», «Схемы вариантов» as «Схема в вопросе»).
describe('foliwake drive to-docs: a block with several heading fields', () => {
  const heading = (name, level, ru) => ({ name, type: 'heading', level, min: 0, label: { ru, en: name } });
  const definitions = JSON.parse(packText);
  definitions.blocks.dsl.fields.push(
    heading('button', 3, 'Надпись на кнопке'),
    heading('alt', 2, 'Описание для чтения с экрана'),
    heading('after', 4, 'Подпись после ответа'),
  );
  const questionFields = definitions.blocks.question.fields;
  const afterSetup = questionFields.findIndex((f) => f.name === 'setup') + 1;
  questionFields.splice(afterSetup, 0, heading('scheme', 3, 'Схема в вопросе'));
  questionFields.splice(afterSetup + 1, 0, heading('option-drawings', 4, 'Схемы вариантов'));
  const dslPack = parsePack(JSON.stringify(definitions)).pack;
  let dslRoot;
  before(async () => {
    dslRoot = path.join(root, 'dsl-code');
    for (const [name, definition] of Object.entries(definitions.blocks)) {
      await mkdir(path.join(dslRoot, 'components', name), { recursive: true });
      await writeFile(path.join(dslRoot, 'components', name, `${name}.json`), JSON.stringify(definition));
    }
    await writeFile(path.join(dslRoot, 'site.yaml'), 'version: 1\nauthoring: blocks-v3\n');
  });

  /** A lesson with one block holding these lines, as the Docs reader writes Markdown. */
  const lessonOf = (block, lines) => {
    const head = ['---\ntitle: "Схемы"\n---\n', '# Схемы\n', '## Слайд {#slayd}\n'];
    return [...head, `:::${block}\n`, ...lines, ':::\n'].join('\n');
  };
  const lessonWith = (...lines) => lessonOf('dsl', ['`env=rural`\n', ...lines]);
  const ANSWERS = '- [x] Да {#a1}\n- [ ] Нет {#a2}\n\n> Почва позволяет\\.\n';
  const questionWith = (...lines) => lessonOf('question', ['## Можно ли полить\\?\n', ...lines, ANSWERS]);

  /** The Markdown the Docs reader gives back for the document `drive to-docs` writes. */
  async function readBack(text) {
    const model = lessonDocument(text, dslPack, 'ru');
    assert.deepEqual(model.problems, []);
    const site = { pack: dslPack, authoringDefault: 'blocks-v3', title: 'ru' };
    const typed = await typedDocument(model.document, model.ids, new Map(), site);
    const version = await documentVersion(typed.document, new Map(), site);
    assert.deepEqual(version.problems, []);
    return { page: version.page, document: typed.document };
  }

  const cases = {
    'alt only': ['## Описание для экрана\\.\n'],
    'button only': ['### Показать\n'],
    'button and alt': ['### Показать\n', '## Описание для экрана\\.\n'],
    'alt and after': ['## Описание для экрана\\.\n', '#### После ответа\n'],
  };
  const questions = {
    'question, option-drawings only': ['#### да\n'],
    'question, scheme only': ['### Перекрёсток\n'],
    'question, scheme and option-drawings': ['### Перекрёсток\n', '#### да\n'],
  };
  const all = [
    ...Object.entries(cases).map(([name, lines]) => [name, lessonWith(...lines)]),
    ...Object.entries(questions).map(([name, lines]) => [name, questionWith(...lines)]),
  ];
  for (const [name, text] of all) {
    test(`${name}: Markdown → document → reader gives the same Markdown; the page is the same`, async () => {
      const { page } = await readBack(text);
      assert.equal(page, text);
      const file = await lessonFolder(`several_${name.replace(/[ ,]+/g, '_')}`, text);
      const report = await run(file, { codeRoot: dslRoot });
      assert.deepEqual(report.problems, []);
      assert.deepEqual(report.local, [], reportLines(report).join('\n'));
    });
  }

  test('every heading field but the first is written under its label; the first is a bare heading line', async () => {
    const { document } = await readBack(lessonWith('## Описание для экрана\\.\n'));
    const texts = JSON.stringify(document);
    assert.match(texts, /Описание для чтения с экрана/);
    assert.doesNotMatch(texts, /Надпись на кнопке/);
    assert.equal(formHeadings(document).length, 0);
    const question = (await readBack(questionWith('#### да\n'))).document;
    const bare = formHeadings(question).map((p) => p.paragraph.elements.map((e) => e.textRun?.content).join(''));
    assert.deepEqual(bare, ['Можно ли полить?\n'], 'the prompt, the first heading field, stays a bare heading line');
    assert.match(JSON.stringify(question), /Схемы вариантов/);
  });

  /** The paragraphs in a heading style inside the document's block forms (tables). */
  function formHeadings(document) {
    const tables = document.tabs[0].documentTab.body.content.filter((e) => e.table);
    const cells = tables.flatMap((t) => t.table.tableRows.flatMap((r) => r.tableCells));
    const paragraphs = cells.flatMap((c) => c.content.filter((e) => e.paragraph));
    return paragraphs.filter((p) => /^HEADING_/.test(p.paragraph.paragraphStyle?.namedStyleType ?? ''));
  }
});
