// A mark of a closed block that closes nothing stops the page, however it is written and wherever it stands: its text
// would be published for everybody. Marks on the opening lines of blocks: test/content/access-marks.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { foldSource } from '../../dist/content/source-fold.js';
import { compiled } from './closed-blocks-pack.js';

const MARK = '{access=club.read}';
const OPENER = `:::explanation ${MARK}`;
const SECRET = 'Secret text.';
const INVALID = 'ACCESS_MARK_INVALID';
const UNREAD = 'ACCESS_MARK_UNREAD';

const block = (opener, closer = ':::') => `${opener}\n\n${SECRET}\n\n${closer}`;
/** The block with the same signs before (and after) both of its marker lines. */
const around = (before, after = '') => block(`${before}${OPENER}${after}`, `${before}:::${after}`);
const GOOD = `${OPENER}\n\nFine.\n\n:::\n\n`;

/** By group: each source with the code that refuses it. */
const REFUSED = {
  'a fence that is not closed, above the block': {
    backticks: [UNREAD, `\`\`\`js\nx()\n\n${block(OPENER)}`],
    tildes: [UNREAD, `~~~\nx()\n\n${block(OPENER)}`],
    'closed with the other sign': [UNREAD, `\`\`\`\nx()\n~~~\n\n${block(OPENER)}`],
    'closed too short': [UNREAD, `\`\`\`\`\nx()\n\`\`\`\n\n${block(OPENER)}`],
    'closed with a word behind it': [UNREAD, `\`\`\`js\nx()\n\`\`\` js\n\n${block(OPENER)}`],
    'beside a block that is closed well': [UNREAD, `${GOOD}\`\`\`js\nx()\n\n${block(OPENER)}`],
    'closed by the end of the next one': [UNREAD, `\`\`\`js\nx()\n\n${block(OPENER)}\n\n\`\`\`js\ny()\n\`\`\``],
    'closed by the beginning of the next one': [UNREAD, `\`\`\`\nx()\n\n${block(OPENER)}\n\n\`\`\`\ny()\n\`\`\``],
    'with an indented line for its end': [UNREAD, `\`\`\`\nx()\n\n${block(OPENER)}\n\n    \`\`\``],
  },
  'indented marker lines are code, the text between them is not': {
    tab: [UNREAD, around('\t')],
    'four spaces': [UNREAD, around('    ')],
    'in a list': [UNREAD, `- item\n\n      ${OPENER}\n\n${SECRET}\n\n      :::`],
    'in a quote': [UNREAD, around('>     ')],
  },
  'something before the marker': {
    'no-break space': [UNREAD, around('\u00a0')],
    'ideographic space': [UNREAD, around('\u3000')],
    'zero-width space': [UNREAD, around('\u200b')],
    'byte order mark': [UNREAD, around('\ufeff')],
    'right-to-left mark': [UNREAD, around('\u200f')],
    bullet: [UNREAD, around('• ')],
    'task item': [UNREAD, around('- [ ] ')],
    bold: [UNREAD, around('**', '**')],
    heading: [UNREAD, around('## ')],
    struck: [UNREAD, around('~~', '~~')],
    word: [UNREAD, around('Note ')],
    'two colons': [UNREAD, block(`::explanation ${MARK}`, '::')],
    'wide colons': [INVALID, block(`：：：explanation ${MARK}`, '：：：')],
    entities: [INVALID, block(`&colon;&colon;&colon;explanation ${MARK}`, '&colon;&colon;&colon;')],
    'table row': [UNREAD, `| a |\n|---|\n| ${OPENER} |\n\n${SECRET}\n\n| ::: |`],
  },
  'a mark that is not on the opening line': {
    'a paragraph of its own': [UNREAD, block(`:::explanation\n\n${MARK}`)],
    'above the block': [UNREAD, block(`${MARK}\n\n:::explanation`)],
    'on the heading of the block': [UNREAD, block(`:::explanation\n\n### Why ${MARK}`)],
    'on a heading': [UNREAD, `## Why ${MARK}\n\n${SECRET}`],
    'on a list item': [UNREAD, `- ${SECRET} ${MARK}`],
    'on a fence': [UNREAD, `\`\`\`js ${MARK}\n${SECRET}\n\`\`\``],
    'in a sentence': [UNREAD, `${SECRET} ${MARK}`],
    'in inline code of the lines around it': [UNREAD, `\`a\n${OPENER}\n${SECRET}\n\``],
  },
  'an argument that means the mark': {
    'wide braces and sign': [INVALID, block(':::anything ｛access＝club.read｝')],
    colon: [INVALID, block(':::anything access:club.read')],
    parentheses: [INVALID, block(':::anything (access:club.read)')],
    'the right alone': [INVALID, block(':::anything club.read')],
    'a Cyrillic letter': [INVALID, block(':::anything аccess=club.read')],
  },
  'a mark in other letters': {
    'zero-width characters': [UNREAD, `{acc\u200bess=club.read} ${SECRET}`],
    'soft hyphens': [UNREAD, `{ac\u00adcess=club\u00ad.read} ${SECRET}`],
    accents: [UNREAD, `{áccéss=club.read} ${SECRET}`],
    capitals: [UNREAD, `{ACCESS = CLUB.READ} ${SECRET}`],
    'Cyrillic letters': [UNREAD, `{ассеѕѕ=сlub.rеаd} ${SECRET}`],
    misspelled: [UNREAD, `{acess=club.read} ${SECRET}`],
    'without braces': [UNREAD, `(access: !club.read) ${SECRET}`],
    'over two lines': [UNREAD, `{\naccess=club.read} ${SECRET}`],
    references: [UNREAD, `&#123;access&equals;club.read&#x7D; ${SECRET}`],
    'bold inside': [UNREAD, `{**access**=club.read} ${SECRET}`],
    'a backslash before another sign': [UNREAD, `{access\\=club.read} ${SECRET}`],
    'a backslash behind a backslash': [UNREAD, `\\\\{access=club.read} ${SECRET}`],
  },
};

for (const [group, cases] of Object.entries(REFUSED)) {
  test(group, async () => {
    for (const [name, [code, body]] of Object.entries(cases)) {
      const page = await compiled(body);
      assert.equal(page.body, null, name);
      const told = page.diagnostics.filter((each) => each.code.startsWith('ACCESS_')).map((each) => each.code);
      assert.deepEqual([...new Set(told)], [code], name);
    }
  });
}

test('the error says where the mark is, how to write it and how to show it as text', async () => {
  const page = await compiled(`Text.\n\n${SECRET} ${MARK}`);
  const { line, column, message, fix } = page.diagnostics.find(({ code }) => code === UNREAD);
  assert.deepEqual([line, column], [11, 14]);
  assert.match(message, /^`\{access=club\.read|^`\{access/);
  assert.match(fix, /`:::name \{access=club\.read\}`.*To show it as text, write `\\\{access=…\}`/);
  const inFence = await compiled(`\`\`\`\nx()\n\n${block(OPENER)}`);
  const [told] = inFence.diagnostics.filter(({ code }) => code === UNREAD);
  assert.match(told.message, /a code fence of a page that has one without a closing line/);
  assert.match(told.fix, /`:::explanation \{access=club\.read\}`/);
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
  };
  for (const [name, line] of Object.entries(LINES)) {
    const start = performance.now();
    foldSource(line);
    await compiled(`${line}\n\nx\n\n:::`);
    const took = performance.now() - start;
    assert.ok(took < 5000, `${name}: ${Math.round(took)} ms`);
  }
});
