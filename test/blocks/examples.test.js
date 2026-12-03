// The example file format (src/blocks/examples.ts): split at level-2 headings,
// ids from `{#id}` or a slug of the title, the intro, and the file's own problems.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { exampleFileOf, isExampleFile, isExampleId, parseExampleFile } from '../../dist/blocks/examples.js';

test('the file of a block and which paths are example files', () => {
  assert.equal(exampleFileOf('note'), 'components/note/note.example.md');
  assert.ok(isExampleFile('components/note/note.example.md'));
  for (const file of ['components/note/other.example.md', 'components/note/note.md', 'content/note.example.md', 'components/Note/Note.example.md', 'components/note/sub/note.example.md']) assert.ok(!isExampleFile(file), file);
});

test('examples are split at `<!-- example: … -->` lines; the text before the first is the intro', () => {
  const text = '# Note\n\nA remark.\n\n<!-- example: Text only -->\n\n:::note\n\nHello.\n\n:::\n\n<!-- example: With a title {#titled} -->\n\n:::note\n\n### T\n\nX.\n\n:::\n';
  const file = parseExampleFile(text);
  assert.equal(file.intro, '# Note\n\nA remark.\n\n');
  assert.deepEqual(file.examples.map(({ id, title, line }) => ({ id, title, line })), [
    { id: 'text-only', title: 'Text only', line: 6 },
    { id: 'titled', title: 'With a title', line: 14 },
  ]);
  assert.equal(file.examples[0].markdown, '\n:::note\n\nHello.\n\n:::\n\n');
  assert.equal(text.split('\n')[file.examples[1].line], ':::note', 'line is where the example Markdown starts');
  assert.deepEqual(file.problems, []);
});

test('markers inside fenced code and headings of any level do not split; no marker means one example', () => {
  const fenced = parseExampleFile('<!-- example: One -->\n\n```md\n<!-- example: not a heading -->\n```\n\n### Sub\n\ntext\n');
  assert.deepEqual(fenced.examples.map((e) => e.title), ['One']);
  const single = parseExampleFile(':::note\n\nHello.\n\n:::\n');
  assert.deepEqual(single.examples.map(({ id, title, line }) => ({ id, title, line })), [{ id: 'example', title: 'Example', line: 1 }]);
  assert.equal(single.intro, '');
});

test('ids: slugs, closing #s, a fallback for titles without letters, and the file problems', () => {
  const file = parseExampleFile('<!-- example: Ünïcode Title! -->\n\nx\n\n<!-- example: 123 -->\n\ny\n\n<!-- example: ¿¡ -->\n\nz\n');
  assert.deepEqual(file.examples.map((e) => [e.id, e.title]), [['unicode-title', 'Ünïcode Title!'], ['example-123', '123'], ['example-3', '¿¡']]);
  assert.ok(file.examples.every((e) => isExampleId(e.id) && e.problems.length === 0), 'ids made from titles are always valid');
  const bad = parseExampleFile('<!-- example: A {#same} -->\n\nx\n\n<!-- example: B {#same} -->\n\ny\n\n<!-- example: C {#Bad_Id} -->\n\nz\n\n<!-- example: D {#../../victim} -->\n\nw\n\n<!-- example: Empty -->\n');
  assert.deepEqual(bad.examples.map((e) => [e.id, e.problems.map((p) => [p.code, p.line])]), [
    ['same', []],
    ['same', [['EXAMPLE_ID_DUPLICATE', 5]]],
    ['Bad_Id', [['EXAMPLE_ID_INVALID', 9]]],
    ['../../victim', [['EXAMPLE_ID_INVALID', 13]]],
    ['empty', [['EXAMPLE_EMPTY', 17]]],
  ]);
  assert.deepEqual(bad.problems, [], 'problems of an example belong to it');
  assert.deepEqual(parseExampleFile('  \n').problems.map((p) => p.code), ['EXAMPLE_EMPTY']);
});

test('a block whose field is a ## heading can have examples', () => {
  const file = parseExampleFile('# Casualty fix\n\n<!-- example: Basic -->\n:::casualty-fix\n\n## What do you do first?\n\nCall for help.\n\n:::\n\n<!-- example:   -->\n\n## Not a separator\n');
  assert.deepEqual(file.examples.map(({ id, title, line }) => ({ id, title, line })), [
    { id: 'basic', title: 'Basic', line: 4 },
    { id: 'example-2', title: 'Example 2', line: 13 },
  ]);
  assert.match(file.examples[0].markdown, /^:::casualty-fix\n\n## What do you do first\?/);
  assert.equal(parseExampleFile('<!-- example: {#only-id} -->\n\nx\n').examples[0].id, 'only-id');
  assert.equal(parseExampleFile('Text <!-- example: inline --> x\n').examples.length, 1, 'a marker is a line of its own');
});

test('marker edges: trailing blanks are allowed; a title never swallows `-->`', () => {
  assert.deepEqual(parseExampleFile('<!-- example: A -->   \n\nx\n').examples.map((e) => e.title), ['A']);
  const glued = parseExampleFile('<!-- example: A --> <!-- x -->\n\nx\n');
  assert.deepEqual(glued.examples.map((e) => [e.id, e.title]), [['example', 'Example']], 'not a marker: the line stays content (raw HTML, refused when rendered)');
  assert.equal(parseExampleFile('<!--example:B-->\n\ny\n').examples[0].title, 'B');
});
