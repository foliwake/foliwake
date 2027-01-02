// Every mistake of one character on the opening line of a closed block: the page is refused, or the block is closed all
// the same. No block goes out to everybody without an error.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { compiled } from './closed-blocks-pack.js';

const MARK = '{access=club.read}';
const SECRET = 'Secret text.';
/** `:::anything` takes any word, so no other check finds the mistake. */
const WIDE = [`:::anything ${MARK}`, `:::anything scene ${MARK}`];
const LINES = [`:::explanation ${MARK}`, `:::note ${MARK}`, `:::note wide ${MARK}`, ...WIDE];

const INSERTED = [
  ...[' ', '\t', '\u00a0', '\u200b', '\n', '\r', '\r\n', '\u2028'],
  ...['\\', '!', '*', '_', '`', '"', '#', '<', '/', '-', '.', ':', '{', '}', '=', '1', 'x'],
];
/** The neighbours of a sign on the keyboard. */
const NEIGHBOURS = {
  ...{ a: 'qsz', b: 'vn', c: 'xv', d: 'sf', e: 'wr', l: 'k;', r: 'et', s: 'ad', u: 'yi' },
  ...{ ' ': '\u00a0\t', '=': '-+:0', '.': ',/>', '{': '[(', '}': '])', ':': ';.' },
};

/** The mistakes at the place `at` of a line. */
function mistakesAt(line, at) {
  const [before, sign, after] = [line.slice(0, at), line[at], line.slice(at + 1)];
  const inserted = INSERTED.map((each) => before + each + sign + after);
  const replaced = [...(NEIGHBOURS[sign] ?? ''), sign.toUpperCase()].map((each) => before + each + after);
  const swapped = before + after.slice(0, 1) + sign + after.slice(1);
  return [...inserted, ...replaced, swapped, before + after];
}

/** Each line with one mistake. An exclamation sign before the right is none: it shows the block to guests. */
function mistakesIn(line) {
  const all = new Set([...line].flatMap((_, at) => mistakesAt(line, at)));
  return [...all].filter((each) => each !== line && !each.includes('{access=!club.read}'));
}

/** The mistakes of `lines` after which the text of the block is public and no error tells it. */
async function openAfter(lines, pageOf, options) {
  const open = [];
  for (const mistake of lines.flatMap(mistakesIn)) {
    const { body } = await compiled(pageOf(mistake), options);
    if (body?.includes(SECRET)) open.push(mistake);
  }
  return open;
}

test('the mistakes are many, and a mark without one closes its block', async () => {
  assert.ok(mistakesIn(LINES[0]).length > 900);
  // `:::anything` needs a word, so without one the page is refused whatever its mark says.
  for (const line of LINES.filter((each) => each !== WIDE[0])) {
    const { body } = await compiled(`${line}\n\n${SECRET}\n\n:::`);
    assert.equal(body.includes(SECRET), false, line);
  }
});

test('one mistake leaves no block open without an error', async () => {
  assert.deepEqual(await openAfter(LINES, (line) => `${line}\n\n${SECRET}\n\n:::`), []);
});

test('nor in a block that is one paragraph, or stands in a list', async () => {
  assert.deepEqual(await openAfter(WIDE, (line) => `${line}\n${SECRET}\n:::`), []);
  assert.deepEqual(await openAfter(WIDE.slice(0, 1), (line) => `- a\n\n  ${line}\n\n  ${SECRET}\n\n  :::`), []);
});

test('nor in a page that its source made of a document', async () => {
  const escaped = (text) => text.replace(/[!-/:-@[-`{-~]/g, '\\$&').replace(/\r\n|\r|\n/g, '\\\n');
  const pageOf = (line) => `${escaped(line)}\n\n${SECRET}\n\n\\:\\:\\:`;
  assert.deepEqual(await openAfter(WIDE.slice(0, 1), pageOf, { ofDocument: true }), []);
});
