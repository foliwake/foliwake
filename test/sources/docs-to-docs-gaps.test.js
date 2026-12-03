// `foliwake drive to-docs`, what the first version could not carry (gaps of the Docs converter), on
// lesson pages: a handbook chapter with GFM tables and quotes
// («Ответ» under «Проверьте себя»), a lesson with `exam` in its front matter and a `:::section-metadata`
// (seed_storage), a lesson with a link to another lesson (garden_scenes), and a page whose title is
// not its `# …` heading. Each is written as the document, read back by the google-docs converter and compiled:
// the same page. A Docs lesson under /v2 gives the same query index row as its Markdown lesson under /lessons.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import sharp from 'sharp';

import { parseQueryConfig } from '@foliwake/release-formats/query';

import { buildSite } from '../../dist/content/index.js';
import { parsePack } from '../../dist/content/pack.js';
import { buildIndexObject, parseIndexObject } from '../../dist/publish/indexes.js';
import { lessonDocument } from '../../dist/sources/docs-migration/lesson-model.js';
import { reportLines } from '../../dist/sources/docs-migration/report.js';
import { toDocs } from '../../dist/sources/docs-migration/to-docs.js';
import { documentVersion, stampedDocument } from '../../dist/sources/docs-migration/versions.js';
import { hunkNotes } from '../../dist/sources/docs-migration/compare-notes.js';
import { reasonText } from '../../dist/sources/docs-migration/bulk-reasons.js';
import { compileRules, mapDocument } from '../../dist/sources/mappings.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => readFile(path.join(here, 'fixtures', 'docs-lessons', name), 'utf8');
const packText = await readFile(path.join(here, '..', 'plugins', 'google-docs', 'fixtures', 'lesson-blocks.json'), 'utf8');
const { pack } = parsePack(packText);
const SITE = 'https://gadget.live.example.net';

let root;
let codeRoot;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-to-docs-gaps-'));
  codeRoot = path.join(root, 'code');
  for (const [name, definition] of Object.entries(JSON.parse(packText).blocks)) {
    await mkdir(path.join(codeRoot, 'components', name), { recursive: true });
    await writeFile(path.join(codeRoot, 'components', name, `${name}.json`), JSON.stringify(definition));
  }
  await writeFile(path.join(codeRoot, 'site.yaml'), 'version: 1\nauthoring: blocks-v3\n');
});
after(() => rm(root, { recursive: true, force: true }));

/** A page folder as Drive for desktop shows it: lesson/ru.md and images/ with one distinct PNG per name. */
async function pageFolder(name, text) {
  const folder = path.join(root, 'Georgia', name);
  await mkdir(path.join(folder, 'lesson'), { recursive: true });
  await mkdir(path.join(folder, 'images'), { recursive: true });
  const names = [...new Set([...text.matchAll(/\.\.\/images\/([^)"\s]+)/g)].map((m) => m[1]))];
  for (const [i, image] of names.entries()) {
    const background = { r: (53 * i) % 256, g: 90, b: (29 * i) % 256 };
    await writeFile(path.join(folder, 'images', image), await sharp({ create: { width: 3 + i, height: 4, channels: 3, background } }).png().toBuffer());
  }
  const file = path.join(folder, 'lesson', 'ru.md');
  await writeFile(file, text);
  return file;
}

const run = (file, extra = {}) =>
  toDocs({ file, codeRoot, out: path.join(root, 'out', `${path.basename(path.dirname(path.dirname(file)))}.docx`), upload: null, documentId: null, acceptDiff: false, archive: null, log: () => {}, ...extra });

/** The paragraphs and tables of the document's body. */
const bodyOf = (model) => model.document.tabs[0].documentTab.body.content;
const tables = (model) => bodyOf(model).filter((e) => 'table' in e);
const cellText = (cell) => cell.content.map((p) => p.paragraph.elements.map((e) => e.textRun?.content ?? '').join('').trim()).join(' | ');

describe('drive to-docs: tables, quotes, page and section tables, site links', () => {
  test('a handbook chapter: GFM tables are Docs tables, quotes indented paragraphs; the same page', async () => {
    const text = await fixture('plant_watering.handbook.ru.md');
    const model = lessonDocument(text, pack, 'ru');
    assert.deepEqual(model.problems, []);
    const [first] = tables(model);
    assert.deepEqual(first.table.tableRows[0].tableCells.map(cellText), ['Сигнал', 'Суть', 'Почему']);
    const quotes = bodyOf(model).filter((e) => e.paragraph?.paragraphStyle.indentStart?.magnitude === 36);
    assert.equal(quotes.length, 2);
    const report = await run(await pageFolder('plant_watering_handbook', text));
    assert.deepEqual(report.problems, []);
    assert.deepEqual(report.local, [], reportLines(report).join('\n'));
    assert.deepEqual(report.notes.local.map((n) => n.kind), Array(6).fill('heading-id'), 'the generated heading IDs are notes');
    assert.match(reportLines(report).join('\n'), /Note: 6 × a slide heading without \{#id\} gets the document's heading ID/);
  });

  test('`exam` goes in the page table, `:::section-metadata` in a section table before its slide; the same page', async () => {
    const text = await fixture('seed_storage.ru.md');
    const model = lessonDocument(text, pack, 'ru');
    assert.deepEqual(model.problems, []);
    const captions = tables(model).map((t) => cellText(t.table.tableRows[0].tableCells[0]));
    assert.equal(captions.at(-1), 'page', 'the page table is the last element');
    assert.deepEqual(tables(model).at(-1).table.tableRows.slice(1).map((r) => r.tableCells.map(cellText)), [['exam', 'seed_basics | seed_sorting']]);
    const section = bodyOf(model).findIndex((e) => e.table && cellText(e.table.tableRows[0].tableCells[0]) === 'section');
    assert.equal(bodyOf(model)[section + 1].paragraph.paragraphStyle.namedStyleType, 'HEADING_2', 'the section table stands right before its slide');
    assert.equal(bodyOf(model)[section - 1].paragraph.paragraphStyle.pageBreakBefore, true, 'the new page starts before the table');
    const report = await run(await pageFolder('seed_storage', text));
    assert.deepEqual(report.problems, []);
    assert.deepEqual(report.local, [], reportLines(report).join('\n'));
  });

  test('a link to another lesson is written under --site-url and read back as its root path; without it, a problem', async () => {
    const text = await fixture('garden_scenes.ru.md');
    const file = await pageFolder('garden_scenes', text);
    const report = await run(file, { siteUrl: SITE });
    assert.deepEqual(report.problems, []);
    assert.deepEqual(report.local, [], reportLines(report).join('\n'));
    const links = bodyOf(lessonDocument(text, pack, 'ru', SITE)).flatMap((e) => e.paragraph?.elements ?? []).map((r) => r.textRun?.textStyle.link?.url).filter(Boolean);
    assert.deepEqual(links, [`${SITE}/lessons/garden-tools`]);
    const without = await run(file);
    assert.ok(without.problems.some((p) => /needs the site address \(--site-url\): \/lessons\/garden-tools/.test(p)), without.problems.join('\n'));
  });

  test('a title other than the `# …` heading is a `title` row; the same page title', async () => {
    const text = '---\ntitle: "Подписи к рассаде — поймите рисунок"\n---\n# Подписи к рассаде\n\n## Впереди сухая грядка {#welcome}\n\nТекст.\n';
    const model = lessonDocument(text, pack, 'ru');
    assert.deepEqual(tables(model).at(-1).table.tableRows.slice(1).map((r) => r.tableCells.map(cellText)), [['title', 'Подписи к рассаде — поймите рисунок']]);
    const report = await run(await pageFolder('seedling_labels_title', text));
    assert.deepEqual(report.problems, []);
    assert.deepEqual(report.local, [], reportLines(report).join('\n'));
  });

  test('what still cannot be written: `path` in front matter, a quote right after a quote, column alignment', () => {
    const text = '---\ntitle: Урок\npath: /x\n---\n# Урок\n\n> один\n\n> два\n\n| a | b |\n| :-: | - |\n| 1 | 2 |\n';
    const { problems } = lessonDocument(text, pack, 'ru');
    assert.ok(problems.some((p) => /"path" cannot be written/.test(p)), problems.join('\n'));
    assert.ok(problems.some((p) => /two quotes in a row/.test(p)), problems.join('\n'));
    assert.ok(problems.some((p) => /column alignment/.test(p)), problems.join('\n'));
  });
});

describe('a Docs lesson under /v2 and its Markdown lesson under /lessons: the same query index row', () => {
  // The Gadget lesson rule (site show, 2026-11-20) and the lessons site's index (query.yaml), each for both trees.
  const rule = (prefix) => ({
    match: '{topic_order}. {topic_title} [{topic}]/{order}. {*} [{subtopic}]/lesson/{lang:ru|en|ka}.md',
    path: `${prefix}/lessons/ge/{topic}/{subtopic}/{lang}`,
    metadata: { country: 'ge', topic: '{topic}', topic_title: '{topic_title}', number: '{topic_order}.{order}', subtopics: ['{subtopic}'], exam: ['{subtopic}'], licenses: ['B', 'B1'], lang: '{lang}', template: 'lesson' },
  });
  const QUERY = `version: 1
indices:
  lessons:
    include: ["/lessons/**"]
    exclude: ["/lessons"]
    target: /lessons/query-index.json
    properties: [title, description, lang, country, topic, topic_title, number, subtopics, exam, licenses]
  lessons-v2:
    include: ["/v2/lessons/**"]
    exclude: ["/v2/lessons"]
    target: /v2/lessons/query-index.json
    properties: [title, description, lang, country, topic, topic_title, number, subtopics, exam, licenses]
`;
  const DOCUMENT = '16. Хранение и порядок [storage]/2. Хранение семян и сортировка пакетов [seed_basics]/lesson/ru.md';

  /** The engine's page of `markdown` at the document's path, with the rule's values; `files`: beside it (relative path → bytes). */
  async function pageOf(markdown, prefix, dir, files) {
    const file = path.join(dir, ...DOCUMENT.split('/'));
    for (const [relative, bytes] of files) {
      await mkdir(path.dirname(path.resolve(path.dirname(file), relative)), { recursive: true });
      await writeFile(path.resolve(path.dirname(file), relative), bytes);
    }
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, markdown.replace(/^---\n/, `---\nid: rights-${prefix === '' ? 'md' : 'docs'}\n`));
    const rules = compileRules([rule(prefix)]);
    const mapper = (source) => mapDocument(rules, source, 'lessons');
    const built = await buildSite({ cwd: dir, contentRoot: dir, siteBlocks: { pack }, authoringDefault: 'blocks-v3', mapper });
    assert.deepEqual(built.diagnostics.filter((d) => d.severity === 'error').map((d) => d.message), []);
    return built.pages[0];
  }

  const entryOf = (page) => ({ page_id: page.id, metadata: { title: page.title, description: page.description, lang: page.lang, fields: page.fields ?? {} } });

  test('country, topic, number, subtopics, licenses from the rules; exam from the page table', async () => {
    const text = await fixture('seed_storage.ru.md');
    const model = lessonDocument(text, pack, 'ru');
    const picture = await sharp({ create: { width: 5, height: 4, channels: 3, background: { r: 10, g: 80, b: 160 } } }).png().toBuffer();
    const markdownPage = await pageOf(text, '', await mkdtemp(path.join(root, 'md-')), model.images.map((i) => [i.url, picture]));
    const images = new Map(model.images.map((i) => [i.objectId, picture]));
    const site = { pack, authoringDefault: 'blocks-v3', title: 'ru' };
    const stamped = await stampedDocument(model.document, model.ids, images, site);
    assert.equal(stamped.problem, null);
    const read = await documentVersion(stamped.document, images, site);
    assert.deepEqual(read.problems, []);
    const docFiles = read.files.map(([relative, bytes]) => [relative.replace(/^lesson\//, ''), bytes]);
    const documentPage = await pageOf(read.page, '/v2', await mkdtemp(path.join(root, 'docs-')), docFiles);
    assert.equal(documentPage.path, '/v2/lessons/ge/storage/seed_basics/ru');
    const { config } = parseQueryConfig(new TextEncoder().encode(QUERY));
    const rowOf = (index, page) => parseIndexObject(buildIndexObject(index, { [page.path]: entryOf(page) }, 'ru').bytes).rows[0];
    const [mdRow, docsRow] = [rowOf(config.indices[0], markdownPage), rowOf(config.indices[1], documentPage)];
    assert.equal(mdRow[0], '/lessons/ge/storage/seed_basics/ru');
    assert.deepEqual(docsRow.slice(1), mdRow.slice(1), 'every column but the path');
    const exam = config.indices[1].properties.indexOf('exam') + 1;
    assert.equal(docsRow[exam], mdRow[exam]);
    assert.match(mdRow[exam], /seed_basics.*seed_sorting/, 'the lesson\'s own exam list, not the rule\'s');
  });
});

describe('drive to-docs: what "the same page" accepts as a note, and nothing else', () => {
  test('a heading ID (a slug, or another than the Markdown gives); a line break inside a paragraph (a soft break is a space in Docs)', () => {
    assert.deepEqual(hunkNotes(['<h2>Карта темы</h2>'], ['<h2 id="karta-temy">Карта темы</h2>'], 2).map((n) => [n.kind, n.line]), [['heading-id', 3]]);
    assert.deepEqual(hunkNotes(['<h2 id="intro">Вступление</h2>'], ['<h2 id="vstuplenie">Вступление</h2>'], 0).map((n) => n.kind), ['heading-id']);
    const left = ['<p><strong>Вопрос:</strong> Какая грядка первая?', 'А) Лейка', 'Б) Шланг</p>'];
    const right = ['<p><strong>Вопрос:</strong> Какая грядка первая? А) Лейка Б) Шланг</p>'];
    assert.deepEqual(hunkNotes(left, right, 10).map((n) => n.kind), ['line-break']);
  });

  test('a link to a heading ID that changed, other text, a line break in <pre>: differences', () => {
    assert.equal(hunkNotes(['<p><a href="#intro">назад</a></p>'], ['<p><a href="#vstuplenie">назад</a></p>'], 0), null);
    assert.equal(hunkNotes(['<p>Сухая', 'земля</p>'], ['<p>Сухая: земля</p>'], 0), null);
    assert.equal(hunkNotes(['<pre><code>a', 'b</code></pre>'], ['<pre><code>a b</code></pre>'], 0), null);
  });

  test('reasons are counted without their lines', () => {
    assert.equal(reasonText('line 66: a `---` that does not start a slide (a Heading 2)'), 'a `---` that does not start a slide (a Heading 2)');
    assert.equal(reasonText('front matter: "path" cannot be written in Google Docs (the address comes from the source rules)'), 'front matter: "…" cannot be written in Google Docs (the address comes from the source rules)');
  });
});
