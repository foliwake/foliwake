// Page sections (`blocks-v3`, spec "sections of a page"): the separator, `:::section-metadata`,
// the diagnostics with their original positions, the shared ID namespace and the HTML.
import '../isolate-ledger.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildSite } from '../../dist/content/index.js';
import { parsePack } from '../../dist/content/pack.js';
import { readSiteCode } from '../../dist/content/site-code.js';

const CARD = { label: { ru: 'Карточка' }, fields: [{ name: 'title', type: 'heading', level: 3 }, { name: 'text', type: 'text', min: 0 }] };
const PACK = parsePack(JSON.stringify({ schema: 'foliwake-blocks/1', blocks: { card: CARD } })).pack;
const FRONT_MATTER_LINES = 6; // ---, id, path, title, authoring, ---

function source(body, front = '') {
  return `---\nid: p\npath: /p\ntitle: P\n${front}---\n${body}\n`;
}

async function render(body, { front = 'authoring: blocks-v3\n', pack = PACK, ...options } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-sections-'));
  try {
    await mkdir(path.join(dir, 'content'), { recursive: true });
    await writeFile(path.join(dir, 'content', 'p.md'), source(body, front));
    const built = await buildSite({ cwd: dir, siteBlocks: { pack }, ...options });
    return built.pages[0];
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** `code@line:column`, with the line counted in the Markdown body (1 is its first line). */
const found = (page) => page.diagnostics.map((d) => `${d.code}@${d.line - FRONT_MATTER_LINES}:${d.column}`);
const errors = (page) => page.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code);
const warnings = (page) => page.diagnostics.filter((d) => d.severity === 'warning').map((d) => d.code);
const sectionCount = (html) => (html.match(/<section data-section/g) ?? []).length;

test('`---` separates sections; the HTML is sibling section containers', async () => {
  const page = await render('# О нас\n\nМы готовим.\n\n---\n\n## Как\n\nКоротко.\n\n---\n\n## Контакты\n\nПишите.');
  assert.deepEqual(page.diagnostics, []);
  assert.equal(
    page.body,
    '<section data-section>\n<h1>О нас</h1>\n<p>Мы готовим.</p>\n</section>\n<section data-section>\n<h2>Как</h2>\n<p>Коротко.</p>\n</section>\n<section data-section>\n<h2>Контакты</h2>\n<p>Пишите.</p>\n</section>',
  );
});

test('a page without a separator has one section; the front matter lines make none', async () => {
  const page = await render('# Title\n\nText.');
  assert.deepEqual(page.diagnostics, []);
  assert.equal(page.body, '<section data-section>\n<h1>Title</h1>\n<p>Text.</p>\n</section>');
});

test('`Title` then `---` stays a heading and warns at the underline, with the fix', async () => {
  const page = await render('# Title\n\nLine\n---\n\nAfter.');
  assert.deepEqual(found(page), ['SECTION_SETEXT_HEADING@4:1']);
  assert.equal(page.diagnostics[0].severity, 'warning');
  assert.match(page.diagnostics[0].fix, /blank line/);
  assert.equal(sectionCount(page.body), 1);
  assert.match(page.body, /<h2>Line<\/h2>/);
});

test('`***` and `___` stay <hr> and split nothing, with no warning', async () => {
  for (const rule of ['***', '___', '* * *']) {
    const page = await render(`# T\n\nA\n\n${rule}\n\nB`);
    assert.deepEqual(page.diagnostics, [], rule);
    assert.equal(sectionCount(page.body), 1, rule);
    assert.match(page.body, /<hr>/, rule);
  }
});

test('other dash forms stay <hr> with the warning', async () => {
  for (const [rule, column] of [['----', 1], ['- - -', 1], [' ---', 2], ['--- ', 1], ['---\t', 1], ['-----------', 1]]) {
    const page = await render(`# T\n\nA\n\n${rule}\n\nB`);
    assert.deepEqual(found(page), [`SECTION_RULE_NOT_SEPARATOR@5:${column}`], JSON.stringify(rule));
    assert.equal(page.diagnostics[0].severity, 'warning');
    assert.equal(sectionCount(page.body), 1, JSON.stringify(rule));
    assert.match(page.body, /<hr>/, JSON.stringify(rule));
  }
});

test('a line ending of CRLF does not hide a separator', async () => {
  const page = await render('# T\r\n\r\n---\r\n\r\nB');
  assert.deepEqual(page.diagnostics, []);
  assert.equal(sectionCount(page.body), 2);
});

test('code, tables, block quotes and lists are not separated', async () => {
  const cases = {
    'a code fence': '```markdown\n---\n```',
    'an indented code block': 'A\n\n    ---',
    'inline code': '`---`',
    'an escaped dash text': '\\---',
    'a table': '| a | b |\n|---|---|\n| 1 | 2 |',
    'a table with a bare row': 'a | b\n--- | ---\n1 | 2',
    'a block quote': '> A\n>\n> ---\n>\n> B',
    'a list item': '- A\n\n  ---\n\n  B',
  };
  for (const [name, content] of Object.entries(cases)) {
    const page = await render(`# T\n\n${content}\n\nAfter.`);
    assert.deepEqual(errors(page), [], name);
    assert.equal(sectionCount(page.body), 1, name);
  }
});

test('`---` in a block quote stays <hr>', async () => {
  const page = await render('# T\n\n> A\n>\n> ---\n>\n> B');
  assert.deepEqual(page.diagnostics, []);
  assert.match(page.body, /<blockquote>[\s\S]*<hr>[\s\S]*<\/blockquote>/);
});

test('a `---` right after a list or a block quote, at column 1, is a separator', async () => {
  const page = await render('# T\n\n- item\n\n---\n\nNext');
  assert.equal(sectionCount(page.body), 2);
});

test('a thematic break inside a site block fails field validation, as today', async () => {
  const page = await render('# T\n\n:::card\n\n### H\n\n---\n\nText\n\n:::');
  assert.deepEqual(found(page), ['BLOCKS_CONTENT_UNEXPECTED@7:1']);
});

test('a leading separator is a SECTION_EMPTY warning at that separator; the empty section is not rendered', async () => {
  const page = await render('---\n\n# T');
  assert.deepEqual(found(page), ['SECTION_EMPTY@1:1']);
  assert.deepEqual(warnings(page), ['SECTION_EMPTY']);
  assert.equal(page.body, '<section data-section>\n<h1>T</h1>\n</section>');
});

test('a trailing separator is a SECTION_EMPTY warning at that separator; the page renders without it', async () => {
  const page = await render('# T\n\nA\n\n---');
  assert.deepEqual(found(page), ['SECTION_EMPTY@5:1']);
  assert.deepEqual(errors(page), []);
  assert.equal(page.body, '<section data-section>\n<h1>T</h1>\n<p>A</p>\n</section>');
});

test('two separators in a row: a SECTION_EMPTY warning at the second, two sections rendered', async () => {
  const page = await render('# T\n\n---\n\n---\n\nB');
  assert.deepEqual(found(page), ['SECTION_EMPTY@5:1']);
  assert.deepEqual(errors(page), []);
  assert.equal(sectionCount(page.body), 2);
  assert.match(page.body, /<p>B<\/p>/);
});

test('a metadata-only section stays an error (SECTION_METADATA_ONLY) at the separator that ends it, or that opens it at the end', async () => {
  const first = await render(':::section-metadata\n\nstyle: dark\n\n:::\n\n---\n\n# T');
  assert.deepEqual(found(first), ['SECTION_METADATA_ONLY@7:1']);
  assert.deepEqual(errors(first), ['SECTION_METADATA_ONLY']);
  assert.deepEqual(found(await render('# T\n\n---\n\n:::section-metadata\n\nstyle: dark\n\n:::')), ['SECTION_METADATA_ONLY@3:1']);
});

test('a section holding only a link definition is empty (a warning; the definition still resolves)', async () => {
  const page = await render('# T\n\n[x][a]\n\n---\n\n[a]: /p');
  assert.deepEqual(found(page), ['SECTION_EMPTY@5:1']);
  assert.deepEqual(errors(page), []);
  assert.equal(sectionCount(page.body), 1);
  assert.match(page.body, /href="\/p"/);
});

test('metadata maps to the wrapper: id, style normalized, other keys as data-section-*, in that order', async () => {
  const page = await render(':::section-metadata\n\nkind: theory\nstyle:   features    dark  \nid: features\n\n:::\n\n# T');
  assert.deepEqual(page.diagnostics, []);
  assert.equal(page.body, '<section data-section id="features" data-section-style="features dark" data-section-kind="theory">\n<h1>T</h1>\n</section>');
});

test('values are literal: split at the first colon, no YAML, no entities, no Markdown', async () => {
  const page = await render(':::section-metadata\n\ntime: 12:30\npublished: true\nnote: **важно** &amp; [a](b) `c`\nq: "x>y"\n\n:::\n\n# T');
  assert.deepEqual(page.diagnostics, []);
  assert.match(page.body, /data-section-time="12:30"/);
  assert.match(page.body, /data-section-published="true"/);
  assert.match(page.body, /data-section-note="\*\*важно\*\* &#x26;amp; \[a\]\(b\) &#x60;c&#x60;"/);
  assert.match(page.body, /data-section-q="&#x22;x>y&#x22;"/);
  assert.deepEqual(page.images, []);
  assert.deepEqual(page.media, []);
});

test('metadata with a fence, a list, a heading, a quote, HTML or a definition is malformed, at that node', async () => {
  const cases = [
    ['```\nstyle: a\n```', 3],
    ['- style: a', 3],
    ['# style: a', 3],
    ['> style: a', 3],
    ['<div>style: a</div>', 3],
    ['[a]: b', 3],
    ['style: a\n\n[a]: b', 5],
    ['[a]: b\n\nstyle: a', 3],
    ['style: a\n\nkind: b', 5],
    ['style: hero\n---', 3],
    ['---', 3],
  ];
  for (const [inner, line] of cases) {
    const page = await render(`:::section-metadata\n\n${inner}\n\n:::\n\n# T\n\n[link][a]`);
    assert.ok(found(page).includes(`SECTION_METADATA_MALFORMED@${line}:1`), `${JSON.stringify(inner)}: ${found(page)}`);
    assert.equal(page.body, null);
  }
});

test('a definition in malformed metadata defines nothing: a reference to it reports no link problem', async () => {
  const page = await render(':::section-metadata\n\n[a]: /nowhere\n\n:::\n\n# T\n\n[link][a]');
  assert.deepEqual(found(page), ['SECTION_METADATA_MALFORMED@3:1']);
});

test('empty metadata is malformed at the opener', async () => {
  assert.deepEqual(found(await render(':::section-metadata\n\n:::\n\n# T')), ['SECTION_METADATA_MALFORMED@1:1']);
});

test('tight markers are malformed: the markers must be separate paragraphs', async () => {
  assert.deepEqual(found(await render(':::section-metadata\nstyle: hero\n:::\n\n# T')), ['SECTION_METADATA_MALFORMED@1:1']);
  assert.deepEqual(found(await render(':::section-metadata\nstyle: hero\n\n:::\n\n# T')), ['SECTION_METADATA_MALFORMED@1:1', 'MARKDOWN_BLOCK_CLOSE_UNEXPECTED@4:1']);
  assert.deepEqual(found(await render(':::section-metadata\n\nstyle: hero\n:::\n\n# T')), ['SECTION_METADATA_MALFORMED@1:1']);
});

test('unclosed metadata: at the opener, and what follows is still read', async () => {
  assert.deepEqual(found(await render('# T\n\n---\n\n:::section-metadata\n\nstyle: a')), ['SECTION_METADATA_MALFORMED@5:1']);
  assert.deepEqual(found(await render('# T\n\n---\n\n:::section-metadata\n\nstyle: a\n\n---\n\nB')), ['SECTION_METADATA_MALFORMED@5:1']);
  assert.deepEqual(found(await render('# T\n\n:::section-metadata\n\nstyle: a\n\n:::card\n\n### H\n\n:::')), ['SECTION_METADATA_MALFORMED@3:1']);
});

test('a marker with a word or an indent is malformed', async () => {
  assert.deepEqual(found(await render(':::section-metadata x\n\nstyle: a\n\n:::\n\n# T')), ['SECTION_METADATA_MALFORMED@1:1']);
  assert.deepEqual(found(await render(' :::section-metadata\n\n# T')), ['SECTION_METADATA_MALFORMED@1:2']);
});

test('a line without a colon and control characters are malformed, at that line', async () => {
  assert.deepEqual(found(await render(':::section-metadata\n\nstyle: a\nno colon\n\n:::\n\n# T')), ['SECTION_METADATA_MALFORMED@4:1']);
  assert.deepEqual(found(await render(':::section-metadata\n\nstyle: a\nnote: a\u0007b\n\n:::\n\n# T')), ['SECTION_METADATA_MALFORMED@4:1']);
  assert.deepEqual(found(await render(':::section-metadata\n\nnote: a\tb\n\n:::\n\n# T')), ['SECTION_METADATA_MALFORMED@3:1']);
});

test('metadata not first and a second metadata block: at the second marker', async () => {
  assert.deepEqual(found(await render('# T\n\n:::section-metadata\n\nstyle: a\n\n:::')), ['SECTION_METADATA_POSITION@3:1']);
  assert.deepEqual(found(await render(':::section-metadata\n\nstyle: a\n\n:::\n\n:::section-metadata\n\nkind: b\n\n:::\n\n# T')), ['SECTION_METADATA_POSITION@7:1']);
});

test('key problems: at the key; over 20 keys counts style and id', async () => {
  assert.deepEqual(found(await render(':::section-metadata\n\nStyle: a\n\n:::\n\n# T')), ['SECTION_METADATA_KEY@3:1']);
  assert.deepEqual(found(await render(':::section-metadata\n\n  1a: a\n\n:::\n\n# T')), ['SECTION_METADATA_KEY@3:3']);
  assert.deepEqual(found(await render(':::section-metadata\n\n: a\n\n:::\n\n# T')), ['SECTION_METADATA_KEY@3:1']);
  assert.deepEqual(found(await render(':::section-metadata\n\nstyle: a\nstyle: b\n\n:::\n\n# T')), ['SECTION_METADATA_KEY@4:1']);
  const twenty = Array.from({ length: 18 }, (_, n) => `k${n}: v`).join('\n');
  const allowed = await render(`:::section-metadata\n\nstyle: a\nid: b\n${twenty}\n\n:::\n\n# T`);
  assert.deepEqual(allowed.diagnostics, []);
  const tooMany = await render(`:::section-metadata\n\nstyle: a\nid: b\n${twenty}\nextra: v\n\n:::\n\n# T`);
  assert.deepEqual(found(tooMany), ['SECTION_METADATA_KEY@23:1']);
});

test('value problems: at the value', async () => {
  assert.deepEqual(found(await render(':::section-metadata\n\nkind:\n\n:::\n\n# T')), ['SECTION_METADATA_VALUE@3:5']);
  assert.deepEqual(found(await render(':::section-metadata\n\nstyle: Dark\n\n:::\n\n# T')), ['SECTION_METADATA_VALUE@3:8']);
  assert.deepEqual(found(await render(':::section-metadata\n\nid: 1a\n\n:::\n\n# T')), ['SECTION_METADATA_VALUE@3:5']);
  assert.deepEqual(found(await render(`:::section-metadata\n\nnote: ${'x'.repeat(201)}\n\n:::\n\n# T`)), ['SECTION_METADATA_VALUE@3:7']);
  assert.deepEqual((await render(`:::section-metadata\n\nnote: ${'я'.repeat(200)}\n\n:::\n\n# T`)).diagnostics, []);
  const idCase = await render(':::section-metadata\n\nid: Features\n\n:::\n\n# T');
  assert.match(idCase.body, /id="Features"/, 'case sensitive, as a heading anchor');
});

test('a section `id` repeats: rejected at the second occurrence', async () => {
  const page = await render(':::section-metadata\n\nid: a\n\n:::\n\n# T\n\n---\n\n:::section-metadata\n\nid: a\n\n:::\n\nB');
  assert.deepEqual(found(page), ['SECTION_ID_DUPLICATE@13:1']);
});

test('a section `id` and a heading anchor share a namespace, whichever comes second', async () => {
  const anchorSecond = await render(':::section-metadata\n\nid: faq\n\n:::\n\n# T {#faq}');
  assert.deepEqual(found(anchorSecond), ['SECTION_ID_DUPLICATE@7:1']);
  const keySecond = await render('# T {#faq}\n\n---\n\n:::section-metadata\n\nid: faq\n\n:::\n\nB');
  assert.deepEqual(found(keySecond), ['SECTION_ID_DUPLICATE@7:1']);
});

test('the namespace includes heading anchors in block fields', async () => {
  const page = await render(':::section-metadata\n\nid: faq\n\n:::\n\n# T\n\n:::card\n\n### H {#faq}\n\n:::');
  assert.deepEqual(found(page), ['SECTION_ID_DUPLICATE@11:1']);
});

test('a heading ID is never copied to its wrapper, and anchors keep working', async () => {
  const page = await render('# T {#top}\n\nA');
  assert.deepEqual(page.diagnostics, []);
  assert.equal(page.body, '<section data-section>\n<h1 id="top">T</h1>\n<p>A</p>\n</section>');
});

test('two heading anchors with one ID keep their own code', async () => {
  const page = await render('# T {#a}\n\n## B {#a}');
  assert.deepEqual(found(page), ['CONTENT_HEADING_ID_DUPLICATE@3:1']);
});

test('exactly one h1 and the level check run over the whole page, not per section', async () => {
  assert.deepEqual((await render('# T\n\n## A\n\n---\n\n### B\n\n---\n\n## C')).diagnostics, []);
  assert.deepEqual(found(await render('# T\n\n---\n\n# U')), ['CONTENT_H1_COUNT@5:1']);
  assert.deepEqual(found(await render('## A\n\n---\n\nB')).filter((key) => key.startsWith('CONTENT_H1_COUNT')).length, 1);
  assert.deepEqual(found(await render('# T\n\n---\n\n### B')), ['CONTENT_HEADING_SKIP@5:1']);
});

test('blocks sit inside sections and are never cut by one; the page lists them', async () => {
  const page = await render(':::section-metadata\n\nstyle: cards\n\n:::\n\n# T\n\nText.\n\n:::card\n\n### H\n\nBody\n\n:::\n\n---\n\nNext.');
  assert.deepEqual(page.diagnostics, []);
  assert.deepEqual(page.components, ['card']);
  assert.deepEqual(Object.keys(page.siteBlocks), ['card']);
  assert.equal(
    page.body,
    '<section data-section data-section-style="cards">\n<h1>T</h1>\n<p>Text.</p>\n<div data-component="card" class="card">\n<h3 data-field="title">H</h3>\n<p data-field="text">Body</p>\n</div>\n</section>\n<section data-section>\n<p>Next.</p>\n</section>',
  );
});

test('a metadata marker inside an open block is a nested block, not metadata', async () => {
  const page = await render('# T\n\n:::card\n\n### H\n\n:::section-metadata\n\nstyle: a\n\n:::');
  assert.ok(found(page).includes('MARKDOWN_BLOCK_NESTED@7:1'), String(found(page)));
});

test('blocks-v3 is allowed on a page with no site blocks; a block without definitions is reported at the block', async () => {
  const plain = await render('# T\n\n---\n\nB', { pack: null });
  assert.deepEqual(plain.diagnostics, []);
  assert.equal(sectionCount(plain.body), 2);
  const blocked = await render('# T\n\n:::card\n\n### H\n\n:::', { pack: null });
  assert.deepEqual(found(blocked), ['BLOCKS_PACK_MISSING@3:1']);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-sections-'));
  try {
    await mkdir(path.join(dir, 'content'), { recursive: true });
    await writeFile(path.join(dir, 'content', 'p.md'), source('# T\n\n---\n\nB', 'authoring: blocks-v3\n'));
    const built = await buildSite({ cwd: dir });
    assert.deepEqual(built.pages[0].diagnostics, [], 'no block definitions supplied at all');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('blocks-v3 inherits heading anchors and block fields; component fences still work', async () => {
  const page = await render('# T {#top}\n\n```component\nname: hero\ntitle: Hi\n```');
  assert.deepEqual(page.diagnostics, []);
  assert.deepEqual(page.components, ['hero']);
  assert.match(page.body, /^<section data-section>\n<h1 id="top">T<\/h1>\n<div data-component="hero" class="hero">/);
});

test('older dialects are unchanged: `---` is a rule, there are no wrappers and no section codes', async () => {
  for (const front of ['', 'authoring: blocks-v1\n', 'authoring: blocks-v2\n']) {
    const page = await render('# T\n\nA\n\n---\n\nB\n\nLine\n---\n\n----', { front });
    assert.deepEqual(errors(page), [], front);
    assert.deepEqual(warnings(page), [], front);
    assert.equal(sectionCount(page.body), 0, front);
    assert.match(page.body, /^<h1>T<\/h1>\n<p>A<\/p>\n<hr>/, front);
  }
});

test('the site default applies; front matter overrides it both ways', async () => {
  const body = '# T\n\nA\n\n---\n\nB';
  assert.equal(sectionCount((await render(body, { front: '', authoringDefault: 'blocks-v3' })).body), 2, 'default on');
  assert.equal(sectionCount((await render(body, { front: 'authoring: blocks-v2\n', authoringDefault: 'blocks-v3' })).body), 0, 'page opts out');
  assert.equal(sectionCount((await render(body, { front: 'authoring: blocks-v3\n', authoringDefault: 'blocks-v2' })).body), 2, 'page opts in');
  assert.equal(sectionCount((await render(body, { front: '', authoringDefault: null })).body), 0, 'no default');
});

test('an empty or unknown `authoring` is a front matter error and does not mean the site default', async () => {
  for (const front of ['authoring:\n', 'authoring: ""\n', 'authoring: blocks-v9\n', 'authoring: 3\n']) {
    const page = await render('---\n\n# T', { front, authoringDefault: 'blocks-v3' });
    assert.deepEqual(errors(page), ['CONTENT_AUTHORING_UNKNOWN'], front);
    assert.equal(page.body, null, front);
  }
});

test('a site cannot define section-metadata: not as a block, not as a folder, not in a descriptor', async () => {
  const fromPack = parsePack(JSON.stringify({ schema: 'foliwake-blocks/1', blocks: { 'section-metadata': CARD } }));
  assert.equal(fromPack.pack, null);
  assert.match(fromPack.issues[0].message, /section-metadata/);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-sections-'));
  try {
    await mkdir(path.join(dir, 'components/section-metadata'), { recursive: true });
    await writeFile(path.join(dir, 'components/section-metadata/section-metadata.css'), '');
    const folder = await readSiteCode(dir);
    assert.ok(folder.issues.some((issue) => /section-metadata/.test(issue.message)), JSON.stringify(folder.issues));
    await rm(path.join(dir, 'components/section-metadata'), { recursive: true });
    await writeFile(path.join(dir, 'components/components.json'), JSON.stringify({ htmlContract: 1, components: { 'section-metadata': { css: false, js: false } } }));
    const descriptor = await readSiteCode(dir);
    assert.ok(descriptor.issues.some((issue) => /section-metadata/.test(issue.message)), JSON.stringify(descriptor.issues));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an unrendered page does not list an image-looking metadata value as an image', async () => {
  const body = ':::section-metadata\n\nnote: ![a](missing.png)\n\n:::\n\n# T\n\n![b](real.png)';
  const unrendered = await render(body, { renderPages: () => false });
  assert.deepEqual(unrendered.images, ['real.png']);
  const opted = await render(body, { front: 'authoring: blocks-v2\n', renderPages: () => false });
  assert.deepEqual(opted.images, ['missing.png', 'real.png'], 'on an older dialect it is an ordinary paragraph');
});

test('the tutorial pages pass', async () => {
  const home = await render(':::section-metadata\n\nstyle: hero dark\n\n:::\n\n# Вырастите рассаду с первого раза\n\nСоветы.\n\n[Попробовать бесплатно](/p)\n\n---\n\n:::section-metadata\n\nstyle: features\nid: features\n\n:::\n\n## Что внутри\n\n:::card\n\n### Советы\n\nКаждая тема.\n\n:::\n\n:::card\n\n### Проверка\n\nВопросы.\n\n:::\n\n---\n\n:::section-metadata\n\nstyle: footer dark\n\n:::\n\n[Условия](/p) · [Контакты](/p)');
  assert.deepEqual(home.diagnostics, []);
  assert.equal(sectionCount(home.body), 3);
  const lesson = await render(':::section-metadata\n\nkind: intro\n\n:::\n\n# Инструменты\n\nКак понять.\n\n## Лопата {#hand-up}\n\nНельзя.\n\n---\n\n:::section-metadata\n\nkind: practice\n\n:::\n\n## Проверьте {#check-hand-up}\n\nЧто делать?');
  assert.deepEqual(lesson.diagnostics, []);
  assert.match(lesson.body, /data-section-kind="practice">\n<h2 id="check-hand-up">/);
});
