// Keys of block definitions for authoring tools (content/authoring-keys.ts, components/editor.json): checked
// like the other keys, never in the definition's signature, carried in the release's blocks.json; presets name
// examples of the block, a group one of editor.json's groups.
import '../isolate-ledger.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePack } from '../../dist/content/pack.js';
import { parseEditorConfig } from '../../dist/content/editor-config.js';
import { buildCodeRelease } from '../../dist/publish/code.js';
import { blockDefinitionSchema } from '../../dist/blocks/schema.js';
import { STARTERS_ROOT } from 'create-foliwake/starters';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const pack = (blocks) => parsePack(JSON.stringify({ schema: 'foliwake-blocks/1', blocks }));

const PLAIN = {
  variants: { '': { en: 'One' }, multiple: { en: 'Several' } },
  fields: [
    { name: 'question', type: 'heading', level: 3 },
    { name: 'options', type: 'choices', itemQuote: 'why', correct: { '': 'exactly-one', multiple: 'at-least-one' } },
    { name: 'explanation', type: 'text', min: 0, max: null },
  ],
};
const AUTHORED = {
  ...PLAIN,
  description: { en: 'A question with answers.', ru: 'Вопрос с ответами.' },
  keywords: { en: ['quiz', 'question'], ru: ['вопрос'] },
  group: 'questions',
  icon: 'quiz',
  view: { kind: 'question', accent: 'info' },
  presets: ['basic'],
  editors: { notepad: { view: { kind: 'card' }, icon: 'quiz-alt' } },
  fields: [
    { ...PLAIN.fields[0], help: { en: 'Ask one thing.' }, placeholder: { en: 'Your question' }, role: 'prompt' },
    {
      ...PLAIN.fields[1],
      role: 'answers',
      add_label: { en: 'Add an answer' },
      format: 'plain-text',
      itemQuoteLabel: { en: 'Why' },
      idValues: {
        left: { label: { en: 'Left' }, icon: 'arrow-left', alias: { multiple: 'l' } },
        none: { label: { en: 'None of them' }, exclusive: true },
      },
    },
    { ...PLAIN.fields[2], role: 'explanation', help: { en: 'Shown after an answer.' } },
  ],
};

test('authoring keys: accepted, kept apart from the fields, not in the signature', () => {
  const plain = pack({ quiz: PLAIN });
  const authored = pack({ quiz: AUTHORED });
  assert.deepEqual(authored.issues, []);
  const block = authored.pack.blocks.get('quiz');
  assert.equal(block.signature, plain.pack.blocks.get('quiz').signature, 'equal HTML, equal signature');
  assert.deepEqual(block.fields, plain.pack.blocks.get('quiz').fields, 'no authoring key enters a PackField');
  assert.equal(block.authoring.group, 'questions');
  assert.deepEqual(block.authoring.view, { kind: 'question', accent: 'info' });
  assert.deepEqual(block.authoring.presets, ['basic']);
  assert.equal(block.authoring.fields.options.role, 'answers');
  assert.deepEqual(block.authoring.fields.options.idValues.none, { label: { en: 'None of them' }, icon: undefined, exclusive: true, alias: undefined });
  const sceneArgument = {
    name: 'id',
    pattern: '^[a-z/]+$',
    help: { en: 'The scene id' },
    placeholder: { en: 'road/intro' },
    format: 'scene-id',
  };
  const argument = pack({ scene: { argument: sceneArgument, fields: [{ name: 'text', type: 'text' }] } });
  assert.deepEqual(argument.issues, []);
  const expected = { help: { en: 'The scene id' }, placeholder: { en: 'road/intro' }, format: 'scene-id' };
  assert.deepEqual(argument.pack.blocks.get('scene').authoring.argument, expected);
});

test('authoring keys: each wrong value is refused at its own pointer', () => {
  const field = (index, extra) => ({ ...PLAIN, fields: PLAIN.fields.map((f, i) => (i === index ? { ...f, ...extra } : f)) });
  const cases = [
    [{ ...PLAIN, description: { en: 'x'.repeat(4097) } }, '/blocks/quiz/description'],
    [{ ...PLAIN, description: 'A question' }, '/blocks/quiz/description'],
    [{ ...PLAIN, keywords: ['quiz'] }, '/blocks/quiz/keywords'],
    [{ ...PLAIN, group: 'Questions' }, '/blocks/quiz/group'],
    [{ ...PLAIN, icon: 'quiz.svg' }, '/blocks/quiz/icon'],
    [{ ...PLAIN, view: { kind: 'banner' } }, '/blocks/quiz/view/kind'],
    [{ ...PLAIN, view: { accent: '#ff0000' } }, '/blocks/quiz/view/accent'],
    [{ ...PLAIN, view: { colour: 'red' } }, '/blocks/quiz/view'],
    [{ ...PLAIN, presets: ['basic', 'basic'] }, '/blocks/quiz/presets'],
    [{ ...PLAIN, editors: { notepad: { palette: 'x' } } }, '/blocks/quiz/editors/notepad'],
    [{ ...PLAIN, editors: { Notepad: {} } }, '/blocks/quiz/editors/Notepad'],
    [field(0, { role: 'title' }), '/blocks/quiz/fields/0/role'],
    [field(0, { help: { en: '' } }), '/blocks/quiz/fields/0/help'],
    [field(0, { format: 'Gadget' }), '/blocks/quiz/fields/0/format'],
    [field(0, { idValues: {} }), '/blocks/quiz/fields/0/idValues'],
    [field(1, { idValues: { '1x': {} } }), '/blocks/quiz/fields/1/idValues/1x'],
    [field(1, { idValues: { left: { colour: 'red' } } }), '/blocks/quiz/fields/1/idValues/left'],
    [field(1, { idValues: { left: { exclusive: 'yes' } } }), '/blocks/quiz/fields/1/idValues/left/exclusive'],
    [field(1, { idValues: { left: { alias: { many: 'l' } } } }), '/blocks/quiz/fields/1/idValues/left/alias'],
    [field(1, { variantIds: ['left'] }), '/blocks/quiz/fields/1/variantIds'],
    [field(1, { idValues: { left: {} }, variantIds: { many: ['left'] } }), '/blocks/quiz/fields/1/variantIds/many'],
    [field(1, { idValues: { left: {} }, variantIds: { multiple: [] } }), '/blocks/quiz/fields/1/variantIds/multiple'],
    [field(1, { idValues: { left: {} }, variantIds: { '': ['left', 'left'] } }), '/blocks/quiz/fields/1/variantIds/'],
    [field(1, { idValues: { left: {} }, variantIds: { '': ['right'] } }), '/blocks/quiz/fields/1/variantIds/'],
    [field(1, { variantIds: { '': ['left'] } }), '/blocks/quiz/fields/1/variantIds/'],
    [field(2, { variantIds: {} }), '/blocks/quiz/fields/2/variantIds'],
    [field(2, { itemQuoteLabel: { en: 'Why' } }), '/blocks/quiz/fields/2/itemQuoteLabel'],
    [{ ...PLAIN, fields: [PLAIN.fields[0], { ...PLAIN.fields[1], itemQuote: undefined, itemQuoteLabel: { en: 'Why' } }] }, '/blocks/quiz/fields/1/itemQuoteLabel'],
  ];
  for (const [definition, pointer] of cases) {
    const parsed = pack({ quiz: JSON.parse(JSON.stringify(definition)) });
    assert.equal(parsed.pack, null, pointer);
    assert.deepEqual(parsed.issues.map((issue) => issue.pointer), [pointer], JSON.stringify(definition).slice(0, 200));
  }
  const argument = pack({ scene: { argument: { name: 'id', pattern: '^[a-z]+$', format: 'Scene' }, fields: [{ name: 'text', type: 'text' }] } });
  assert.deepEqual(argument.issues.map((issue) => issue.pointer), ['/blocks/scene/argument/format']);
});

test('variantIds: a variant lists known ids as it names them (an alias there); not in the signature', () => {
  const options = {
    ...PLAIN.fields[1],
    idValues: { left: { label: { en: 'Left' }, alias: { multiple: 'l' } }, none: { label: { en: 'None' } } },
    variantIds: { multiple: ['l', 'none'] },
  };
  const parsed = pack({ quiz: { ...PLAIN, fields: [PLAIN.fields[0], options, PLAIN.fields[2]] } });
  assert.deepEqual(parsed.issues, []);
  const block = parsed.pack.blocks.get('quiz');
  assert.deepEqual(block.authoring.fields.options.variantIds, { multiple: ['l', 'none'] });
  assert.equal(block.signature, pack({ quiz: PLAIN }).pack.blocks.get('quiz').signature);
  const byKeyOptions = { ...options, variantIds: { multiple: ['left'] } };
  const byKey = pack({ quiz: { ...PLAIN, fields: [PLAIN.fields[0], byKeyOptions] } });
  assert.deepEqual(byKey.issues.map((issue) => issue.pointer), ['/blocks/quiz/fields/1/variantIds/multiple']);
  assert.match(byKey.issues[0].message, /"left"/);
});

test('the schema describes every authoring key (block, field, argument)', () => {
  const schema = blockDefinitionSchema();
  for (const key of ['description', 'keywords', 'group', 'icon', 'view', 'presets', 'editors']) assert.ok(schema.properties[key], key);
  for (const key of ['help', 'placeholder', 'format']) assert.ok(schema.properties.argument.properties[key], `argument ${key}`);
  const choices = schema.properties.fields.items.oneOf.find((variant) => variant.properties.type.const === 'choices');
  const choicesKeys = ['help', 'add_label', 'placeholder', 'role', 'format'];
  choicesKeys.push('idValues', 'variantIds', 'itemQuoteLabel');
  for (const key of choicesKeys) assert.ok(choices.properties[key], `choices ${key}`);
  const text = schema.properties.fields.items.oneOf.find((variant) => variant.properties.type.const === 'text');
  assert.equal(text.properties.idValues, undefined, 'idValues only on choices');
});

/** A code release of one quiz block with `definition`, its examples and an optional editor.json. */
async function release(definition, { examples = null, editor = null } = {}) {
  const inputs = new Map([
    ['scripts/components.js', Buffer.from(await readFile(path.join(STARTERS_ROOT, 'shared/scripts/components.js')))],
    ['styles/styles.css', Buffer.from('')],
    ['components/quiz/quiz.json', Buffer.from(JSON.stringify(definition))],
  ]);
  if (examples !== null) inputs.set('components/quiz/quiz.example.md', Buffer.from(examples));
  if (editor !== null) inputs.set('components/editor.json', Buffer.from(typeof editor === 'string' ? editor : JSON.stringify(editor)));
  return buildCodeRelease({ inputs, htmlContract: 2 });
}

const EXAMPLES = '<!-- example: Basic {#basic} -->\n\n:::quiz\n\n### Which one?\n\n- [ ] A {#left}\n- [x] B {#b}\n\n:::\n';
const EDITOR = { groups: [{ id: 'questions', label: { en: 'Questions' }, icon: 'quiz' }], section: { label: { en: 'Section' } }, icons: 'components/editor-icons' };

test('a code release carries the authoring keys in blocks.json and editor.json as a code file', async () => {
  const built = await release(AUTHORED, { examples: EXAMPLES, editor: EDITOR });
  assert.equal(built.problems, undefined, JSON.stringify(built.problems));
  const blocks = JSON.parse(built.files.get('blocks.json'));
  assert.deepEqual(blocks.blocks.quiz.presets, ['basic']);
  assert.deepEqual(blocks.blocks.quiz.fields[1].idValues.none, { label: { en: 'None of them' }, exclusive: true });
  assert.ok(built.record.files['components/editor.json'], 'editor.json is released with the code');
});

test('presets must be usable examples of the block; a group must be one of editor.json\'s', async () => {
  const unknown = await release({ ...AUTHORED, group: undefined, presets: ['missing'] }, { examples: EXAMPLES });
  assert.match(unknown.problems.join('\n'), /BLOCK_PRESET_UNKNOWN components\/quiz\/quiz\.json\/presets\/0: "missing" is not an example of components\/quiz\/quiz\.example\.md/);
  const noFile = await release({ ...AUTHORED, group: undefined });
  assert.match(noFile.problems.join('\n'), /BLOCK_PRESET_UNKNOWN components\/quiz\/quiz\.json\/presets\/0: "basic"/);
  const group = await release({ ...AUTHORED, group: 'media' }, { examples: EXAMPLES, editor: EDITOR });
  assert.match(group.problems.join('\n'), /EDITOR_CONFIG_INVALID components\/quiz\/quiz\.json\/group: The group "media" is not in the groups of components\/editor\.json/);
  const withoutEditor = await release(AUTHORED, { examples: EXAMPLES });
  assert.equal(withoutEditor.problems, undefined, 'without editor.json a group is not checked against it');
});

test('components/editor.json: groups, section label and icons folder are checked', async () => {
  assert.deepEqual(parseEditorConfig(JSON.stringify(EDITOR)).problems, []);
  const cases = [
    ['{', ''],
    ['[]', ''],
    [JSON.stringify({ palette: [] }), '/palette'],
    [JSON.stringify({ groups: {} }), '/groups'],
    [JSON.stringify({ groups: [{ id: 'Q' }] }), '/groups/0/id'],
    [JSON.stringify({ groups: [{ id: 'q' }, { id: 'q' }] }), '/groups/1/id'],
    [JSON.stringify({ groups: [{ id: 'q', label: 'Q' }] }), '/groups/0/label'],
    [JSON.stringify({ groups: [{ id: 'q', colour: 'red' }] }), '/groups/0'],
    [JSON.stringify({ section: { title: 'S' } }), '/section'],
    [JSON.stringify({ icons: '../icons' }), '/icons'],
    [JSON.stringify({ icons: 'components/../scripts' }), '/icons'],
    [JSON.stringify({ icons: 'styles/icons' }), '/icons'],
  ];
  for (const [text, pointer] of cases) assert.deepEqual(parseEditorConfig(text).problems.map((problem) => problem.pointer), [pointer], text);
  const invalid = await release(AUTHORED, { examples: EXAMPLES, editor: '{"groups": 1}' });
  assert.match(invalid.problems.join('\n'), /EDITOR_CONFIG_INVALID components\/editor\.json\/groups/);
});

test('lengths are counted in code points, as JSON Schema maxLength counts them', () => {
  const withHelp = (help) => pack({ quiz: { ...PLAIN, fields: [{ ...PLAIN.fields[0], help: { en: help } }, ...PLAIN.fields.slice(1)] } });
  const emoji = '\u{1F600}';
  assert.deepEqual(withHelp(emoji.repeat(600)).issues, [], '600 code points (1200 UTF-16 units) fit 1024');
  assert.deepEqual(withHelp(emoji.repeat(1024)).issues, []);
  assert.deepEqual(withHelp(emoji.repeat(1025)).issues.map((issue) => issue.pointer), ['/blocks/quiz/fields/0/help']);
  const words = (word) => pack({ quiz: { ...PLAIN, keywords: { en: [word] } } });
  assert.deepEqual(words(emoji.repeat(64)).issues, []);
  assert.deepEqual(words(emoji.repeat(65)).issues.map((issue) => issue.pointer), ['/blocks/quiz/keywords']);
  const description = (text) => pack({ quiz: { ...PLAIN, description: { en: text } } });
  assert.deepEqual(description(emoji.repeat(4096)).issues, []);
  assert.deepEqual(description(emoji.repeat(4097)).issues.map((issue) => issue.pointer), ['/blocks/quiz/description']);
});

test('editor.json without groups (omitted) is fine everywhere; null groups are a problem, not a crash', async () => {
  for (const editor of [{}, { icons: 'components/editor-icons' }, { section: { label: { en: 'Part' } } }]) {
    const parsed = parseEditorConfig(JSON.stringify(editor));
    assert.deepEqual(parsed.problems, [], JSON.stringify(editor));
    assert.deepEqual(parsed.config.groups, [], 'omitted groups are an empty list');
    const built = await release({ ...AUTHORED, group: undefined }, { examples: EXAMPLES, editor });
    assert.equal(built.problems, undefined, JSON.stringify(built.problems));
  }
  assert.deepEqual(parseEditorConfig('{"groups": null}').problems.map((problem) => problem.pointer), ['/groups']);
  const withNull = await release({ ...AUTHORED, group: undefined }, { examples: EXAMPLES, editor: '{"groups": null}' });
  assert.match(withNull.problems.join('\n'), /EDITOR_CONFIG_INVALID components\/editor\.json\/groups: "groups" must be a list/);
  const grouped = await release(AUTHORED, { examples: EXAMPLES, editor: { icons: 'components/editor-icons' } });
  assert.match(grouped.problems.join('\n'), /EDITOR_CONFIG_INVALID components\/quiz\/quiz\.json\/group: The group "questions" is not in the groups/, 'no groups: a named group is unknown');
});

test('a preset must be an example that renders: one with content errors is BLOCK_PRESET_UNKNOWN', async () => {
  const broken = '<!-- example: Basic {#basic} -->\n\n:::quiz\n\n:::\n';
  const built = await release({ ...AUTHORED, group: undefined }, { examples: broken });
  const problems = built.problems.join('\n');
  assert.match(problems, /BLOCK_PRESET_UNKNOWN components\/quiz\/quiz\.json:1:1: \/presets\/0: the example "basic" has errors/);
  assert.match(problems, /components\/quiz\/quiz\.example\.md/, 'the example\'s own errors are reported too');
});
