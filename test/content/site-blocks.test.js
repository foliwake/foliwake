// Site blocks, prototype (two simple blocks, goals and question): a block pack, `:::goals` (list) and `:::question` (heading, text,
// choices, quote) read into named-field HTML, block folders and the generated
// descriptor, an ambiguity proof for packs, and the definitions a page is compiled
// with (publication: test/publish/site-blocks-publish.test.js).
import '../isolate-ledger.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildSite } from '../../dist/content/index.js';
import { MAX_PATTERN, ambiguityWitness, parsePack } from '../../dist/content/pack.js';
import { readSiteCode } from '../../dist/content/site-code.js';

const QUESTION = {
  label: { ru: 'Вопрос' },
  variants: { '': { ru: 'один ответ' }, multiple: { ru: 'несколько ответов' } },
  fields: [
    { name: 'prompt', type: 'heading', level: 2 },
    { name: 'setup', type: 'text', min: 0, max: null },
    { name: 'options', type: 'choices', ids: 'required', minItems: 2, correct: { '': 'exactly-one', multiple: 'at-least-one' } },
    { name: 'explanation', type: 'quote' },
  ],
};
const PACK = { schema: 'foliwake-blocks/1', blocks: { goals: { label: { ru: 'Цели урока' }, fields: [{ name: 'items', type: 'list', minItems: 1, maxItems: 3 }] }, question: QUESTION } };
const page = (body) => `---\nid: p\npath: /p\ntitle: P\nlang: ru\nauthoring: blocks-v2\n---\n# P\n\n${body}\n`;

async function site(body, { pack = PACK, supplied = true } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-site-blocks-'));
  try {
    await mkdir(path.join(dir, 'content'), { recursive: true });
    await writeFile(path.join(dir, 'content', 'p.md'), page(body));
    const parsed = pack === null ? { pack: null } : parsePack(JSON.stringify(pack));
    const built = await buildSite({ cwd: dir, ...(supplied ? { siteBlocks: { pack: parsed.pack } } : {}) });
    return built.pages[0];
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const codes = (p) => p.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code);

test(':::goals renders as a named-field section; inline bold is kept', async () => {
  const p = await site(':::goals\n\n- One\n- Two **bold**\n\n:::');
  assert.deepEqual(codes(p), []);
  assert.equal(p.body, '<h1>P</h1>\n<div data-component="goals" class="goals">\n<ul data-field="items">\n<li data-item>One</li>\n<li data-item>Two <strong>bold</strong></li>\n</ul>\n</div>');
  assert.deepEqual(p.components, ['goals']);
  assert.deepEqual(p.siteBlocks, { goals: parsePack(JSON.stringify(PACK)).pack.blocks.get('goals').signature });
});

test('errors: unknown block, wrong content, item count, word after the name, unclosed, links not yet', async () => {
  assert.deepEqual(codes(await site(':::notes\n\n- a\n\n:::')), ['BLOCKS_UNKNOWN']);
  assert.deepEqual(codes(await site(':::goals\n\nA paragraph.\n\n:::')), ['BLOCKS_CONTENT_UNEXPECTED']);
  assert.deepEqual(codes(await site(':::goals\n\n:::')), ['BLOCKS_CONTENT_UNEXPECTED']);
  assert.deepEqual(codes(await site(':::goals\n\n- a\n- b\n- c\n- d\n\n:::')), ['BLOCKS_ITEMS_COUNT']);
  assert.deepEqual(codes(await site(':::goals extra\n\n- a\n\n:::')), ['BLOCKS_VARIANT_UNKNOWN']);
  assert.deepEqual(codes(await site(':::goals\n\n- a')), ['MARKDOWN_BLOCK_UNCLOSED']);
  assert.deepEqual(codes(await site(':::goals\n\n- [a link](/x)\n\n:::')), ['BLOCKS_INLINE_UNSUPPORTED']);
});

const Q = (opener, options, extra = '') => `${opener}\n\n## Что можно поливать?\n\n${extra}${options}\n\n> Корень и **стебель**.\n\n:::`;

test(':::question multiple: prompt, situation, answers with IDs and correctness, explanation', async () => {
  const p = await site(Q(':::question multiple', '- [ ] Лист {#a1}\n- [x] Корень {#a2}\n- [x] **Стебель** {#a3}', 'Садовник стоит рядом.\n\n'));
  assert.deepEqual(codes(p), []);
  assert.equal(p.body, [
    '<h1>P</h1>',
    '<div data-component="question" class="question" data-variant="multiple">',
    '<h2 data-field="prompt">Что можно поливать?</h2>',
    '<div data-field="setup">',
    '<p>Садовник стоит рядом.</p>',
    '</div>',
    '<ul data-field="options" data-select="multiple">',
    '<li data-item data-option-id="a1" data-correct="false">Лист</li>',
    '<li data-item data-option-id="a2" data-correct="true">Корень</li>',
    '<li data-item data-option-id="a3" data-correct="true"><strong>Стебель</strong></li>',
    '</ul>',
    '<blockquote data-field="explanation">',
    '<p>Корень и <strong>стебель</strong>.</p>',
    '</blockquote>',
    '</div>',
  ].join('\n'));
  assert.deepEqual(p.components, ['question']);
});

test(':::question rules: one right answer for the bare form, IDs required and unique, explanation required', async () => {
  const single = await site(Q(':::question', '- [ ] a {#a1}\n- [x] b {#a2}'));
  assert.deepEqual(codes(single), []);
  assert.match(single.body, /<ul data-field="options" data-select="single">/);
  assert.doesNotMatch(single.body, /data-variant/);
  assert.deepEqual(codes(await site(Q(':::question', '- [x] a {#a1}\n- [x] b {#a2}'))), ['BLOCKS_CORRECT_COUNT']);
  assert.deepEqual(codes(await site(Q(':::question multiple', '- [ ] a {#a1}\n- [ ] b {#a2}'))), ['BLOCKS_CORRECT_COUNT']);
  assert.deepEqual(codes(await site(Q(':::question', '- [ ] a\n- [x] b {#a2}'))), ['BLOCKS_OPTION_ID_MISSING']);
  assert.deepEqual(codes(await site(Q(':::question', '- [ ] a {#a1}\n- [x] b {#a1}'))), ['BLOCKS_OPTION_ID_DUPLICATE']);
  assert.deepEqual(codes(await site(Q(':::question', '- [ ] a {#1a}\n- [x] b {#a2}'))), ['BLOCKS_OPTION_ID_INVALID']);
  assert.deepEqual(codes(await site(Q(':::question', '- [ ] a {#a1}\n- b {#a2}'))), ['BLOCKS_CONTENT_UNEXPECTED']);
  assert.deepEqual(codes(await site(Q(':::question several', '- [ ] a {#a1}\n- [x] b {#a2}'))), ['BLOCKS_VARIANT_UNKNOWN']);
  assert.deepEqual(codes(await site(':::question\n\n## Q?\n\n- [ ] a {#a1}\n- [x] b {#a2}\n\n:::')), ['BLOCKS_CONTENT_UNEXPECTED']);
});

test(':::question lamps with variantIds: exactly its IDs, else a warning naming them; the block renders', async () => {
  const lampOptions = {
    ...QUESTION.fields[2],
    correct: { '': 'exactly-one', multiple: 'at-least-one', lamps: 'at-least-one' },
    idValues: { left: { label: { ru: 'Левая верхняя', en: 'Upper left' } }, lower: { label: { ru: 'Нижняя' } } },
    variantIds: { lamps: ['left', 'lower'] },
  };
  const variants = { ...QUESTION.variants, lamps: { ru: 'лампы' } };
  const fields = QUESTION.fields.map((f) => (f.name === 'options' ? lampOptions : f));
  const pack = { ...PACK, blocks: { ...PACK.blocks, question: { ...QUESTION, variants, fields } } };
  const warnings = (p) => p.diagnostics.filter((d) => d.severity === 'warning');
  const right = await site(Q(':::question lamps', '- [x] Нижняя {#lower}\n- [ ] Левая верхняя {#left}'), { pack });
  assert.deepEqual(right.diagnostics, []);
  const wrongAnswers = '- [x] Левая {#a1}\n- [ ] Нижняя {#lower}\n- [ ] Ещё {#a3}';
  const wrong = await site(Q(':::question lamps', wrongAnswers), { pack });
  assert.deepEqual(codes(wrong), []);
  assert.match(wrong.body, /data-variant="lamps"/);
  const [warning, ...more] = warnings(wrong);
  assert.deepEqual(more, []);
  assert.equal(warning.code, 'BLOCKS_VARIANT_IDS_MISMATCH');
  assert.equal(warning.field, 'options');
  const needed = '`:::question lamps` needs exactly these answers, once each: Левая верхняя {#left}, Нижняя {#lower}.';
  assert.equal(warning.message, `${needed} Missing: left. Not expected: a1, a3.`);
  const byLabel = 'In a Google Docs form write the label as the answer, without an ID: Левая верхняя, Нижняя.';
  assert.equal(warning.fix, `Write one answer per ID: {#left}, {#lower}. ${byLabel}`);
  const otherVariant = await site(Q(':::question multiple', '- [x] a {#a1}\n- [ ] b {#a2}'), { pack });
  assert.deepEqual(otherVariant.diagnostics, []);
});

test('variantIds: a left-out answers field has none; an ID without a label is asked for by ID only', async () => {
  const optional = {
    ...QUESTION.fields[2],
    min: 0,
    correct: { '': 'exactly-one', multiple: 'at-least-one', lamps: 'any' },
    idValues: { left: { label: { ru: 'Левая верхняя' } }, lower: {} },
    variantIds: { lamps: ['left', 'lower'] },
  };
  const variants = { ...QUESTION.variants, lamps: { ru: 'лампы' } };
  const fields = QUESTION.fields.map((f) => (f.name === 'options' ? optional : f));
  const pack = { ...PACK, blocks: { ...PACK.blocks, question: { ...QUESTION, variants, fields } } };
  const page = await site(':::question lamps\n\n## Какие?\n\n> Объяснение.\n\n:::', { pack });
  const [warning, ...more] = page.diagnostics;
  assert.deepEqual(more, []);
  assert.equal(warning.code, 'BLOCKS_VARIANT_IDS_MISMATCH');
  assert.match(warning.message, /once each: Левая верхняя \{#left\}, lower \{#lower\}\. Missing: left, lower\.$/);
  assert.equal(warning.fix, 'Write one answer per ID: {#left}, {#lower}.');
});

test('block folders: definitions assembled per folder, descriptor generated from the files present', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-site-code-'));
  try {
    await mkdir(path.join(dir, 'components', 'goals'), { recursive: true });
    await mkdir(path.join(dir, 'components', 'question'), { recursive: true });
    await writeFile(path.join(dir, 'components', 'goals', 'goals.json'), JSON.stringify(PACK.blocks.goals));
    await writeFile(path.join(dir, 'components', 'goals', 'goals.css'), '');
    await writeFile(path.join(dir, 'components', 'question', 'question.json'), JSON.stringify(QUESTION));
    await writeFile(path.join(dir, 'components', 'question', 'question.css'), '');
    await writeFile(path.join(dir, 'components', 'question', 'question.js'), 'export default function init() {}');
    const code = await readSiteCode(dir);
    assert.deepEqual(code.issues, []);
    assert.deepEqual([...code.pack.blocks.keys()], ['goals', 'question']);
    assert.equal(code.generated, true);
    assert.deepEqual(code.descriptor, { htmlContract: 2, components: { goals: { css: true, js: false }, question: { css: true, js: true } } });
    await writeFile(path.join(dir, 'components', 'goals', 'goals.json'), '{"fields": [{"name": "items", "type": "list", "colour": 1}]}');
    const broken = await readSiteCode(dir);
    assert.equal(broken.pack, null);
    assert.equal(broken.issues[0].file, 'components/goals/goals.json');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('no definitions (none in the code, or none supplied): blocks-v2 pages are refused, never rendered', async () => {
  const none = await site(':::goals\n\n- a\n\n:::', { pack: null });
  assert.deepEqual(codes(none), ['BLOCKS_PACK_MISSING']);
  assert.equal(none.body, null);
  assert.deepEqual(none.siteBlocks, {});
  const unsupplied = await site(':::goals\n\n- a\n\n:::', { supplied: false });
  assert.deepEqual(codes(unsupplied), ['BLOCKS_PACK_MISSING']);
  assert.equal(unsupplied.body, null);
});

test('siteBlocks: only site blocks the page uses, with the signature of their definition; labels do not change it', async () => {
  const both = await site(':::goals\n\n- a\n\n:::\n\n' + Q(':::question', '- [ ] Лист {#a1}\n- [x] Корень {#a2}'));
  assert.deepEqual(codes(both), []);
  const pack = parsePack(JSON.stringify(PACK)).pack;
  assert.deepEqual(both.siteBlocks, { goals: pack.blocks.get('goals').signature, question: pack.blocks.get('question').signature });
  const relabelled = { ...PACK, blocks: { ...PACK.blocks, goals: { ...PACK.blocks.goals, label: { ru: 'Цели' } } } };
  assert.equal(parsePack(JSON.stringify(relabelled)).pack.blocks.get('goals').signature, pack.blocks.get('goals').signature);
  const plain = await site('Just prose.');
  assert.deepEqual(plain.siteBlocks, {});
});

test('pack validation: an argument pattern of up to 1024 characters is accepted, a longer one is refused', () => {
  assert.equal(MAX_PATTERN, 1024);
  const sceneWith = (pattern) => ({
    argument: { name: 'kind', pattern },
    fields: [{ name: 'text', type: 'text' }],
  });
  const patternOf = (length) => `^(?:${'a'.repeat(length - 6)})$`;
  const parse = (pattern) => {
    const pack = { schema: 'foliwake-blocks/1', blocks: { scene: sceneWith(pattern) } };
    return parsePack(JSON.stringify(pack));
  };

  const longest = patternOf(1024);
  assert.equal(longest.length, 1024);
  const accepted = parse(longest);
  assert.deepEqual(accepted.issues, []);
  assert.ok(accepted.pack.blocks.get('scene').argument.pattern.test('a'.repeat(1018)));

  const tooLong = patternOf(1025);
  assert.equal(tooLong.length, 1025);
  const refused = parse(tooLong);
  assert.equal(refused.pack, null);
  assert.deepEqual(refused.issues.map((issue) => issue.pointer), ['/blocks/scene/argument/pattern']);
  assert.equal(refused.issues[0].code, 'BLOCKS_PACK_INVALID');
  assert.equal(refused.issues[0].message, 'The argument pattern must be anchored (^…$) and at most 1024 characters.');
});

test('pack validation: unknown keys, bad types, and ambiguous field sequences are rejected', () => {
  const bad = (blocks) => parsePack(JSON.stringify({ schema: 'foliwake-blocks/1', blocks })).issues.map((i) => i.code);
  assert.deepEqual(bad({ goals: { fields: [{ name: 'items', type: 'list', colour: 'red' }] } }), ['BLOCKS_PACK_INVALID']);
  assert.deepEqual(bad({ goals: { fields: [{ name: 'items', type: 'table' }] } }), ['BLOCKS_PACK_INVALID']);
  assert.deepEqual(bad({ x: { fields: [{ name: 'a', type: 'text', min: 0 }, { name: 'b', type: 'image', min: 0 }, { name: 'c', type: 'text', min: 0 }] } }), ['BLOCKS_PACK_AMBIGUOUS']);
  const field = (name, type, extra = {}) => ({ name, type, level: null, min: 1, max: 1, minItems: 1, maxItems: null, ids: 'optional', correct: {}, ...extra });
  // Unique although adjacent fields share a class (regression cases).
  assert.equal(ambiguityWitness([field('intro', 'text', { min: 0 }), field('body', 'text')]), null);
  assert.deepEqual(ambiguityWitness([field('a', 'text', { min: 0 }), field('b', 'image', { min: 0 }), field('c', 'text', { min: 0 })]), ['paragraph']);
  assert.ok(ambiguityWitness([field('a', 'text', { max: null }), field('b', 'text', { max: null })]));
});
