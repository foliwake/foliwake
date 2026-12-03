// The block root of HTML contract 2, the only contract: `<div data-component>`, with or without sections.
import '../isolate-ledger.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HTML_CONTRACT, buildSite } from '../../dist/content/index.js';
import { parsePack } from '../../dist/content/pack.js';
import { mdastToHast, renderBody } from '../../dist/content/render.js';

const CARD = {
  label: { ru: 'Карточка' },
  variants: { '': { ru: 'обычная' }, wide: { ru: 'широкая' } },
  fields: [{ name: 'title', type: 'heading', level: 3 }],
};
const TOPIC = {
  label: { ru: 'Тема' },
  argument: { name: 'topic', pattern: '^[a-z]+$' },
  fields: [{ name: 'title', type: 'heading', level: 3 }],
};
const PACK = parsePack(JSON.stringify({ schema: 'foliwake-blocks/1', blocks: { card: CARD, topic: TOPIC } })).pack;

async function render(body, { front = '', ...options } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-sections-contract-'));
  try {
    await mkdir(path.join(dir, 'content'), { recursive: true });
    await writeFile(path.join(dir, 'content', 'p.md'), `---\nid: p\npath: /p\ntitle: P\nlang: ru\n${front}---\n# P\n\n${body}\n`);
    const built = await buildSite({ cwd: dir, siteBlocks: { pack: PACK }, ...options });
    return built.pages[0];
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const FENCES = {
  hero: '```component\nname: hero\ntitle: Hi\n```',
  accordion: '```component\nname: accordion\nitems:\n  - title: One\n    answer: Yes\n```',
  lesson: '```component\nname: lesson\nlessonId: L1\nsteps:\n  - id: S1\n    title: Step\n    body: Text.\n```',
  question: '```component\nname: question\nid: "q-3f9a1c2e7b"\nversion: "1"\nselect: "single"\nprompt: "Which?"\noptions:\n  a1: "A"\n  a2: "B"\ncorrect: "a2"\nexplanation: "Because."\n```',
};

function assertBlockRootIsDiv(page, name) {
  assert.deepEqual(page.diagnostics.filter((d) => d.severity === 'error'), [], name);
  assert.match(page.body, new RegExp(`<div data-component="${name}" class="${name}"`), name);
  assert.doesNotMatch(page.body, /<section[^>]*data-component/, name);
}

test('the constant and the default are contract 2, with <div data-component>', async () => {
  assert.equal(HTML_CONTRACT, 2);
  const page = await render(':::card\n\n### H\n\n:::', { front: 'authoring: blocks-v2\n' });
  assert.equal(page.htmlContract, 2);
  assert.match(page.body, /<div data-component="card" class="card">/);
});

test('site blocks have a <div> root, also with a variant and an argument, on a page with no sections', async () => {
  const front = 'authoring: blocks-v2\n';
  const plain = await render(':::card\n\n### H\n\n:::', { front });
  assert.equal(plain.htmlContract, 2);
  assertBlockRootIsDiv(plain, 'card');
  assert.equal(plain.body, '<h1>P</h1>\n<div data-component="card" class="card">\n<h3 data-field="title">H</h3>\n</div>');
  const variant = await render(':::card wide\n\n### H\n\n:::', { front });
  assert.match(variant.body, /<div data-component="card" class="card" data-variant="wide">/);
  const argument = await render(':::topic signs\n\n### H\n\n:::', { front });
  assert.match(argument.body, /<div data-component="topic" class="topic" data-argument="signs">/);
});

test('the section wrapper stays <section data-section>, with the block as a <div> inside', async () => {
  const page = await render(':::card\n\n### H\n\n:::\n\n---\n\n:::section-metadata\n\nid: b\nkind: x\n\n:::\n\nB', { front: 'authoring: blocks-v3\n' });
  assert.deepEqual(page.diagnostics, []);
  assert.equal(
    page.body,
    '<section data-section>\n<h1>P</h1>\n<div data-component="card" class="card">\n<h3 data-field="title">H</h3>\n</div>\n</section>\n<section data-section id="b" data-section-kind="x">\n<p>B</p>\n</section>',
  );
});

test('built-in components on a page with no dialect have a <div> root and keep their attributes', async () => {
  const hero = await render(FENCES.hero, {});
  assertBlockRootIsDiv(hero, 'hero');
  assertBlockRootIsDiv(await render(FENCES.accordion, {}), 'accordion');
  const lesson = await render(FENCES.lesson, {});
  assert.match(lesson.body, /<div data-component="lesson" class="lesson" data-lesson-id="L1">/);
  const question = await render(FENCES.question, {});
  assert.match(question.body, /<div data-component="question" class="question" data-question-id="q-3f9a1c2e7b" data-select="single" data-version="1">/);
});

test('the same built-ins on a site block page go through the site sanitizer path', async () => {
  const lesson = await render(FENCES.lesson, { front: 'authoring: blocks-v2\n' });
  assert.match(lesson.body, /<div data-component="lesson" class="lesson" data-lesson-id="L1">/);
  const question = await render(FENCES.question, { front: 'authoring: blocks-v3\n' });
  assert.match(question.body, /<div data-component="question" class="question" data-question-id="q-3f9a1c2e7b" data-select="single" data-version="1">/);
  assert.match(question.body, /^<section data-section>/);
});

test('the `:::question` and `:::hero` blocks of blocks-v1 have a <div> root', async () => {
  const front = 'authoring: blocks-v1\n';
  assertBlockRootIsDiv(await render(':::question\n\n## Q?\n\n- [ ] a\n- [x] b\n\n> Because.\n\n:::', { front }), 'question');
  assertBlockRootIsDiv(await render(':::hero\n\n## Title\n\nText.\n\n:::', { front }), 'hero');
});

test('the sanitizer refuses block attributes on a <section>, in both paths', () => {
  const blockInSection = { type: 'componentFence', data: { hast: { type: 'element', tagName: 'section', properties: { dataComponent: 'hero', className: ['hero'] }, children: [] } } };
  const root = { type: 'root', children: [blockInSection] };
  assert.throws(() => renderBody(structuredClone(root), [], false, {}), /sanitizer changed/);
  assert.throws(() => renderBody(structuredClone(root), ['hero'], true, {}), /sanitizer changed/);
  assert.ok(mdastToHast(structuredClone(root)));
});

test('section attribute names and the dialect are part of the sanitizer key: one page does not widen another', () => {
  const wrapper = { type: 'pageSection', data: { properties: { 'data-section': true, 'data-section-kind': 'x' } }, children: [] };
  const root = { type: 'root', children: [wrapper] };
  assert.match(renderBody(structuredClone(root), [], true, { dialect: 'blocks-v3', sectionAttributes: ['data-section-kind'] }), /data-section-kind="x"/);
  assert.throws(() => renderBody(structuredClone(root), [], true, { dialect: 'blocks-v3', sectionAttributes: ['data-section-other'] }), /sanitizer changed/);
  assert.throws(() => renderBody(structuredClone(root), [], true, { dialect: 'blocks-v2', sectionAttributes: ['data-section-kind'] }), /sanitizer changed/);
});

