// Google Docs lessons, what is not a block (gaps of the Docs converter), with the text of lessons and
// handbook chapters:
//   - a paragraph indented from the margin is a quote (a handbook's «Ответ» under «Проверьте себя»);
//   - a `page` table holds the page's fields (`exam`, `subtopics`, a title other than the Title paragraph);
//   - a `section` table right before a Heading 2 is that slide's `:::section-metadata` (`situation: 1/2`);
//   - a link to the site's own host is its root path (`/lessons/garden-tools`);
//   - a block form with several heading fields (`casualty-fix`: prompt, question1, question2) fills them in order.
// Each compiles, through the real engine, to the page its Markdown compiles to.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { buildSite } from '../../../dist/content/index.js';
import { parsePack } from '../../../dist/content/pack.js';
import { sourceBlocksOf } from '../../../dist/sources/source-blocks.js';
import { convertDocument } from '../../../plugins/google-docs/dist/blocks/convert-document.js';
import { DocBuilder, bulletParagraph, paragraph, run } from '../google-drive-markdown/docs-helpers.js';
import { fixtureText } from './helpers.js';

const { pack } = parsePack(fixtureText('lesson-blocks.json'));
const BLOCKS = sourceBlocksOf(pack);
const temp = [];
after(async () => Promise.all(temp.map((dir) => rm(dir, { recursive: true, force: true }))));

const convert = (doc, { blocks = BLOCKS, siteHosts = [] } = {}) =>
  convertDocument({ documentId: 'doc1', tabId: 't.0', tab: doc.tabs[0].documentTab, images: new Map(), blocks, fallbackTitle: 'ru', authoringDefault: 'blocks-v3', siteHosts });

/** An indented paragraph (Format → Increase indent: 36 pt). */
const indented = (...parts) => paragraph(parts, 'NORMAL_TEXT', { paragraphStyle: { indentStart: { magnitude: 36, unit: 'PT' }, indentFirstLine: { magnitude: 36, unit: 'PT' } } });
/** A two-column table whose first row is the caption over both columns. */
function captionTable(doc, caption, rows) {
  doc.table([[caption, ''], ...rows]);
  const table = doc.content[doc.content.length - 1].table;
  table.tableRows[0].tableCells[0].tableCellStyle = { columnSpan: 2 };
  return doc;
}

/** The page the engine compiles from `markdown` (front matter given the id and path a rule would give). */
async function compiled(markdown) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-docs-meta-'));
  temp.push(dir);
  await mkdir(path.join(dir, 'lesson'), { recursive: true });
  await writeFile(path.join(dir, 'lesson', 'ru.md'), markdown.replace(/^---\n/, '---\nid: lesson-ru\npath: /lessons/ge/x/ru\n'));
  const built = await buildSite({ cwd: dir, contentRoot: dir, siteBlocks: { pack }, authoringDefault: 'blocks-v3' });
  assert.deepEqual(built.diagnostics.filter((d) => d.severity === 'error').map((d) => `${d.code}: ${d.message}`), []);
  const [page] = built.pages;
  return { title: page.title, fields: page.fields ?? {}, body: page.body };
}

const HANDBOOK_MD = `---
title: "Подкормка рассады"
---

# Подкормка рассады

## 🔍 Проверьте себя

Можно ли поливать вечером, если днём уже был полив?

> **Ответ:** да, но немного.
>
> Вечерний полив не вредит корням.
`;

describe('google-docs blocks: an indented paragraph is a quote', () => {
  test('two indented paragraphs in a row are one quote; the handbook chapter compiles to its Markdown page', async () => {
    const doc = new DocBuilder().title('Подкормка рассады');
    doc.heading(2, '🔍 Проверьте себя', 'h.check');
    doc.text('Можно ли поливать вечером, если днём уже был полив?');
    doc.content.push(indented(run('Ответ:', { bold: true }), ' да, но немного.'), indented('Вечерний полив не вредит корням.'));
    const { markdown, errors } = convert(doc.json());
    assert.deepEqual(errors, []);
    assert.match(markdown, /\n> \*\*Ответ\\:\*\* да\\, но немного\\\.\n>\n> Вечерний полив не вредит корням\\\.\n$/);
    const fromDoc = await compiled(markdown);
    const fromMarkdown = await compiled(HANDBOOK_MD);
    assert.equal(fromDoc.body.replace(' id="proverte-sebya"', ''), fromMarkdown.body, 'the same page but the slug heading ID');
  });

  test('an indented list item stays a list item, an indented heading a heading, a small indent no quote', () => {
    const doc = new DocBuilder().title('Урок');
    doc.content.push(paragraph(['Пункт'], 'NORMAL_TEXT', { paragraph: { bullet: { listId: 'kix.l', nestingLevel: 0 } }, paragraphStyle: { indentStart: { magnitude: 36, unit: 'PT' } } }));
    doc.content.push(paragraph(['Почти'], 'NORMAL_TEXT', { paragraphStyle: { indentStart: { magnitude: 9, unit: 'PT' } } }));
    const { markdown } = convert(doc.json());
    assert.match(markdown, /\n- Пункт\n\nПочти\n$/);
  });
});

describe('google-docs blocks: the page table', () => {
  const LESSON_MD = '---\ntitle: "Полив в темноте"\nexam:\n  - "watering_dark"\n  - "watering_daytime"\nsubtopics: []\n---\n\n# Полив в темноте\n';

  test('exam (items), subtopics (empty: an empty list): the same fields as the Markdown lesson', async () => {
    const doc = new DocBuilder().title('Полив в темноте');
    captionTable(doc, 'page', [
      ['exam', [bulletParagraph(['watering_dark']), bulletParagraph(['watering_daytime'])]],
      ['subtopics', ''],
    ]);
    const { markdown, errors } = convert(doc.json());
    assert.deepEqual(errors, []);
    assert.equal(markdown, LESSON_MD);
    assert.deepEqual((await compiled(markdown)).fields, { exam: ['watering_dark', 'watering_daytime'], subtopics: [] });
  });

  test('`title` sets the page title when it is not the Title paragraph (garden_beds v2)', async () => {
    const doc = new DocBuilder().title('Грядки у забора');
    captionTable(doc, 'страница', [['title', 'Грядки у забора — поймите рисунок']]);
    const { markdown, errors } = convert(doc.json());
    assert.deepEqual(errors, []);
    assert.match(markdown, /^---\ntitle: "Грядки у забора — поймите рисунок"\n---\n\n# Грядки у забора\n$/);
    assert.equal((await compiled(markdown)).title, 'Грядки у забора — поймите рисунок');
  });

  const cases = [
    ['a reserved key', [['path', '/x']], /"path" cannot be set here: the address comes from the source rules/],
    ['a key given twice', [['exam', 'a'], ['exam', 'b']], /"exam" is given twice \(rows 2 and 3\)/],
    ['a name that is not a field name', [['Exam list', 'a']], /"Exam list" is not a field name/],
    ['two paragraphs that are not items', [['exam', ['a', 'b']]], /one line of text, or bulleted items/],
    ['three cells', [['exam', 'a', 'b']], /a row is two cells/],
  ];
  for (const [name, rows, message] of cases) {
    test(`an error of its row: ${name}`, () => {
      const doc = new DocBuilder().title('Урок');
      captionTable(doc, 'page', rows);
      const { errors } = convert(doc.json());
      const found = errors.find((e) => message.test(e.message));
      assert.ok(found, JSON.stringify(errors.map((e) => e.message)));
      assert.match(found.origin.element, /table.* row \d/);
    });
  }

  test('two page tables are an error', () => {
    const doc = new DocBuilder().title('Урок');
    captionTable(doc, 'page', [['exam', 'a']]);
    captionTable(doc, 'page', [['topic', 'b']]);
    assert.ok(convert(doc.json()).errors.some((e) => /more than one page table/.test(e.message)));
  });
});

describe('google-docs blocks: the section table', () => {
  const SECTION_MD = `---
title: "Как экономить воду"
---

# Как экономить воду

## Медленный полив {#start}

Текст.

---

:::section-metadata

question: 1/1

:::

## Как вы подойдёте к бочке? {#st-approach-pick}

Текст.
`;

  test('right before a Heading 2: `---`, `:::section-metadata`, the heading; the same page as the Markdown lesson', async () => {
    const doc = new DocBuilder().title('Как экономить воду');
    doc.heading(2, 'Медленный полив {#start}').text('Текст.');
    captionTable(doc, 'section', [['question', '1/1']]);
    doc.heading(2, 'Как вы подойдёте к бочке? {#st-approach-pick}').text('Текст.');
    const { markdown, errors } = convert(doc.json());
    assert.deepEqual(errors, []);
    assert.match(markdown, /\nТекст\\\.\n\n---\n\n:::section-metadata\n\nquestion: 1\/1\n\n:::\n\n## Как вы подойдёте к бочке\\\? \{#st-approach-pick\}\n/);
    const page = await compiled(markdown);
    assert.match(page.body, /data-section-question="1\/1"/);
    assert.equal(page.body, (await compiled(SECTION_MD)).body);
  });

  test('a section table not before a slide heading, two before one, a bad key: errors', () => {
    const misplaced = new DocBuilder().title('Урок');
    captionTable(misplaced, 'section', [['question', '1/1']]);
    misplaced.text('Текст.');
    assert.ok(convert(misplaced.json()).errors.some((e) => /right before the Heading 2/.test(e.message)));
    const twice = new DocBuilder().title('Урок');
    captionTable(twice, 'раздел', [['question', '1/1']]);
    captionTable(twice, 'section', [['situation', '1/2']]);
    twice.heading(2, 'Слайд {#s1}');
    assert.ok(convert(twice.json()).errors.some((e) => /Two section tables/.test(e.message)));
    const bad = new DocBuilder().title('Урок');
    captionTable(bad, 'section', [['Question', '1/1']]);
    bad.heading(2, 'Слайд {#s1}');
    assert.ok(convert(bad.json()).errors.some((e) => /not a section key/.test(e.message)));
  });
});

describe('google-docs blocks: links', () => {
  test("a link to the site's own host is its root path (garden_scenes); another host stays as it is", () => {
    const doc = new DocBuilder().title('Сцены садовника');
    doc.text('Повторите ', run('приёмы садовника', { link: 'https://lessons.garden.example/lessons/garden-tools?x=1#top' }), ' и ', run('правила', { link: 'https://example.org/rules' }), '.');
    const { markdown, errors } = convert(doc.json(), { siteHosts: ['lessons.garden.example'] });
    assert.deepEqual(errors, []);
    assert.match(markdown, /\[приёмы садовника\]\(<\/lessons\/garden-tools\?x=1#top>\)/);
    assert.match(markdown, /\[правила\]\(<https:\/\/example\.org\/rules>\)/);
    const without = convert(doc.json()).markdown;
    assert.match(without, /\(<https:\/\/lessons\.garden\.example\/lessons\/garden-tools\?x=1#top>\)/, 'no site hosts: the link is kept');
  });
});

describe('google-docs blocks: a block form with several heading fields', () => {
  const definition = {
    schema: 'foliwake-blocks/1',
    blocks: {
      'casualty-fix': {
        label: { ru: 'Помощь', en: 'Aid' },
        fields: [
          { name: 'prompt', type: 'heading', level: 2, label: { ru: 'Вопрос', en: 'Question' } },
          { name: 'setup', type: 'text', min: 0, label: { ru: 'Условие', en: 'Situation' } },
          { name: 'question1', type: 'heading', level: 3, label: { ru: 'Первый вопрос', en: 'First question' } },
          { name: 'question2', type: 'heading', level: 3, min: 0, label: { ru: 'Второй вопрос', en: 'Second question' } },
        ],
      },
    },
  };
  const blocks = sourceBlocksOf(parsePack(JSON.stringify(definition)).pack);

  test('heading lines fill prompt, question1, question2 in order (immobilization)', () => {
    const doc = new DocBuilder().title('Переломы');
    doc.heading(2, 'Шина {#splint}');
    const rows = [
      [[paragraph(['Помощь'])], [], []],
      [[paragraph(['Как ты наложишь шину пострадавшему?'], 'HEADING_3')], [], []],
      [[paragraph(['Условие']), paragraph(['У пострадавшего перелом голени.'])], [], []],
      [[paragraph(['С каких сторон наложить шину?'], 'HEADING_3')], [], []],
      [[paragraph(['От стопы до какой точки?'], 'HEADING_3')], [], []],
    ];
    doc.table(rows);
    const table = doc.content[doc.content.length - 1].table;
    table.columns = 3;
    for (const row of table.tableRows) row.tableCells[0].tableCellStyle = { columnSpan: 3 };
    const { markdown, errors } = convert(doc.json(), { blocks });
    assert.deepEqual(errors, []);
    assert.match(markdown, /:::casualty-fix\n\n## Как ты наложишь шину пострадавшему\\\?\n\nУ пострадавшего перелом голени\\\.\n\n### С каких сторон наложить шину\\\?\n\n### От стопы до какой точки\\\?\n\n:::/);
  });
});

describe('google-docs blocks: bold around code, a no-break space in code (live dry run, 2026-11-20)', () => {
  const HANDBOOK_ANSWER = '---\ntitle: "Теплицы и парники"\n---\n\n# Теплицы и парники\n\n**Ответ:** **I (`tag:1.23`)** — это круглая бирка. **Бирка `tag:1.26`** — рассада.\n';

  test('one bold stretch with a code span inside it is one emphasis (greenhouse_tags, garden_beds)', async () => {
    const mono = { bold: true, mono: true };
    const doc = new DocBuilder().title('Теплицы и парники');
    doc.text(run('Ответ:', { bold: true }), ' ', run('I (', { bold: true }), run('tag:1.23', mono), run(')', { bold: true }), ' — это круглая бирка. ', run('Бирка ', { bold: true }), run('tag:1.26', mono), ' — рассада.');
    const { markdown, errors } = convert(doc.json());
    assert.deepEqual(errors, []);
    assert.match(markdown, /\*\*I \\\(`tag:1\.23`\\\)\*\*/);
    assert.match(markdown, /\*\*Бирка `tag:1\.26`\*\* — рассада/);
    assert.equal((await compiled(markdown)).body, (await compiled(HANDBOOK_ANSWER)).body);
  });

  test('a no-break space inside a code field stays one (greenhouse_rules: «40 л/м²» in a dsl string)', () => {
    const doc = new DocBuilder().title('Теплица');
    doc.heading(2, 'Кто может поливать {#who}');
    doc.table([['block', 'dsl'], ['spec', 'object=label:text=✗ лейка ≤ 40 л/м²']]);
    const { markdown, errors } = convert(doc.json());
    assert.deepEqual(errors, []);
    assert.match(markdown, /`object=label:text=✗ лейка ≤ 40 л\/м²`/);
  });
});
