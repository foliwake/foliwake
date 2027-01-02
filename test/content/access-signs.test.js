// A mark of a closed block that closes nothing stops the page, however it is written and wherever it stands: its text
// would be published for everybody. Marks on the opening lines of blocks: test/content/access-marks.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { foldSource } from '../../dist/content/source-fold.js';
import { ESCAPED, HARMLESS, MARK, NOT_FOUND, OPENER, REFUSED, SECRET, TOLD, block } from './access-sign-inputs.js';
import { V3, compiled } from './closed-blocks-pack.js';

const AS_TEXT = 'ACCESS_MARK_AS_TEXT';

/** The codes of a page that are about marks, each once. */
const told = ({ diagnostics }) => [
  ...new Set(diagnostics.map(({ code }) => code).filter((code) => code.startsWith('ACCESS_'))),
];

for (const [group, cases] of Object.entries(REFUSED)) {
  test(group, async () => {
    for (const [name, [code, body]] of Object.entries(cases)) {
      const page = await compiled(body);
      assert.equal(page.body, null, name);
      assert.deepEqual(told(page), [code], name);
    }
  });
}

test('a mistake in a mark is shown in code, and its line is told', async () => {
  for (const [name, body] of Object.entries(TOLD)) {
    const page = await compiled(body);
    assert.notEqual(page.body, null, name);
    assert.deepEqual(told(page), [AS_TEXT], name);
    const [{ severity, line, message }] = page.diagnostics.filter(({ code }) => code === AS_TEXT);
    assert.equal(severity, 'warning');
    // The page has ten lines above its body.
    assert.match(body.split('\n')[line - 9], /access|club\.read/, `${name}: line ${line}`);
    assert.match(message, /stands in code, so the page shows it to everybody/);
  }
});

test('harmless texts, and marks behind a backslash, pass without a word', async () => {
  for (const [name, body] of Object.entries({ ...HARMLESS, ...ESCAPED })) {
    const page = await compiled(body);
    assert.deepEqual([page.body === null, told(page)], [false, []], `${name}\n${JSON.stringify(page.diagnostics)}`);
  }
});

test('the limits of the search: these are shown', async () => {
  for (const [name, body] of Object.entries(NOT_FOUND)) {
    const page = await compiled(body);
    assert.deepEqual([page.body?.includes(SECRET), told(page)], [true, []], name);
  }
});

test('a page of a document takes no mark, however it is written, and no backslash of its source hides one', async () => {
  const typed = [
    MARK,
    OPENER,
    '{acces=club.read}',
    ':::note access=club.read',
    ':::anything {club.read}',
    `\`${MARK}\``,
    '{ac\\\ncess=club.read}',
  ];
  for (const text of [...typed, '\\:\\:\\:note \\{ac**ce**ss\\=club\\.read\\}', `| a |\n|---|\n| ${MARK} |`]) {
    const page = await compiled(`${text}\n\n${SECRET}`, { ofDocument: true });
    assert.deepEqual([page.body, told(page)], [null, ['ACCESS_UNSUPPORTED']], text);
  }
  const front = `${V3}description: 'Read ${MARK}'\n`;
  assert.deepEqual(told(await compiled('Text.', { ofDocument: true, front })), ['ACCESS_UNSUPPORTED']);
  // On a site without `readers` it is refused where every site reserves the place: at the end of an opening line.
  const without = { readers: null, ofDocument: true };
  assert.deepEqual(told(await compiled('\\:\\:\\:note \\{access\\=x\\}', without)), ['ACCESS_UNSUPPORTED']);
  assert.deepEqual(told(await compiled('The set \\{access\\: x\\}', without)), []);
});

test('the error says where the mark is, how to write it and how to show it as text', async () => {
  const page = await compiled(`Text.\n\n${SECRET} ${MARK}`);
  const { line, column, message, fix } = page.diagnostics.find(({ code }) => code === 'ACCESS_MARK_UNREAD');
  assert.deepEqual([line, column], [11, 14]);
  assert.match(message, /^`\{access=/);
  assert.match(fix, /`:::name \{access=club\.read\}`.*To show it as text, write `\\\{access=…\}`, outside code/);
  const { diagnostics } = await compiled(`\`\`\`\nx()\n\n${block(OPENER)}`);
  const inFence = diagnostics.find(({ code }) => code === 'ACCESS_MARK_UNREAD');
  assert.match(inFence.message, /stands in code, and a site with `readers` cannot show a mark there/);
  assert.match(inFence.fix, /`:::explanation \{access=club\.read\}`/);
});

test('a page without blocks is told how to show a mark, not to change its front matter', async () => {
  for (const front of ['', 'authoring: blocks-v2\n']) {
    const { diagnostics } = await compiled('The value of { access: x }.', { front });
    assert.deepEqual(
      diagnostics.map(({ code, fix }) => [code, fix]),
      [['ACCESS_MARK_UNREAD', 'To show it as text, write `\\{access=…}`, outside code.']],
    );
  }
});

test('the folded source knows the place of each of its characters', () => {
  const { text, offsets, escaped } = foldSource('A\u200bБ&nbsp;\\{ﬁ\r\nС');
  assert.equal(text, 'aб {fi\r\nc');
  assert.deepEqual([...offsets], [0, 2, 3, 9, 11, 11, 12, 13, 14, 15]);
  assert.deepEqual([...escaped], [3]);
});

test('a long line of anything that begins a mark is read in no time', { timeout: 120_000 }, async () => {
  const many = (text, length = 200_000) => text.repeat(length / text.length);
  const LINES = {
    braces: `:::note ${many('{')}`,
    'braces and no letter': `:::note ${many('{.')}`,
    'many signs behind a brace': `:::note {${many('.')}`,
    'equals signs': `:::note access${many('=')}`,
    'braces in a sentence': `x ${many('{')}`,
    'braces and blanks': `x ${many('{ ')}`,
    'one brace and blanks': `x {${many(' ')}x`,
    'the word and blanks': `x access${many(' ')}x`,
    'the word many times': `x ${many('access ')}`,
    'the word with a sign': `x ${many('access= ')}`,
    'marks with exclamation signs': `:::note {access=${many('!')}`,
    'references without an end': `x ${many('&#x')}`,
    backslashes: `x ${many('\\')}{access`,
    backticks: `x ${many('` ')}{access`,
    quotes: `${many('> ', 2000)}:::note {access`,
    'line breaks in braces': `x {${many('ac\n')}`,
    'line breaks in many braces': `x ${many('{ac\ncess ')}`,
    'a break and blanks in braces': `x {ac\n${many(' ')}{`,
  };
  for (const [name, line] of Object.entries(LINES)) {
    const start = performance.now();
    foldSource(line);
    await compiled(`${line}\n\nx\n\n:::`);
    const took = performance.now() - start;
    assert.ok(took < 5000, `${name}: ${Math.round(took)} ms`);
  }
});
