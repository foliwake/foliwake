// Author text of a page is scanned in linear time: a heading, a block field or a table line of 100 000
// characters cannot block the event loop, and the rewritten patterns find exactly what the old ones found.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

import { HEADING_ID_TEXT, headingAnchors } from '../../dist/content/page-heading-anchors.js';
import { softBreaksAsSpaces } from '../../dist/content/soft-breaks.js';
import { TABLE_DELIMITER, looksLikeTable } from '../../dist/content/tables.js';
import { checkLinkUrl } from '../../dist/content/urls.js';
import { LONG, fast, matchOf, randomTexts } from '../helpers/linear-time.js';

const OLD_HEADING_ID_TEXT = /[ \t]*\{#([^{}]*)\}[ \t]*$/;
const OLD_SOFT_BREAK = /[ \t]*(?:\r\n|\n|\r)[ \t]*/g;
const OLD_TABLE_DELIMITER = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

function anchorIds(markdown) {
  const tree = unified().use(remarkParse).parse(markdown);
  const problems = [];
  const anchors = headingAnchors(tree, markdown, (code) => problems.push(code));
  return { ids: anchors.map((anchor) => anchor.id), problems };
}

test('a heading with a long run of blanks before `{#id}` is read in linear time', () => {
  for (const blank of [' ', '\t']) {
    const markdown = `## a${blank.repeat(LONG)}b {#x}\n`;
    assert.deepEqual(fast(`heading, ${JSON.stringify(blank)}`, () => anchorIds(markdown)).ids, ['x']);
  }
});

test('heading anchors: ordinary headings keep their IDs', () => {
  assert.deepEqual(anchorIds('## Title {#t1}\n\n## Other \t{#t2} \n\n## Plain\n').ids, ['t1', 't2']);
});

test('the heading ID suffix finds what the old pattern found', () => {
  for (const text of randomTexts([' ', '\t', 'a', '{', '}', '{#', 'x', '}  '])) {
    assert.deepEqual(matchOf(HEADING_ID_TEXT, text), matchOf(OLD_HEADING_ID_TEXT, text), JSON.stringify(text));
  }
});

test('a block field with long runs of blanks is joined in linear time', () => {
  for (const blank of [' ', '\t']) {
    const value = `a${blank.repeat(LONG)}b\n${blank.repeat(LONG)}c`;
    assert.equal(
      fast(`soft breaks, ${JSON.stringify(blank)}`, () => softBreaksAsSpaces(value)),
      `a${blank.repeat(LONG)}b c`,
    );
  }
});

test('soft breaks become what the old pattern made of them', () => {
  for (const text of randomTexts([' ', '\t', 'a', '\n', '\r', '\r\n', 'b c'])) {
    assert.equal(softBreaksAsSpaces(text), text.replace(OLD_SOFT_BREAK, ' '), JSON.stringify(text));
  }
});

test('a table line with long runs of blanks is checked in linear time', () => {
  for (const line of [
    `-${' '.repeat(LONG)}x`,
    `${' '.repeat(LONG)}x-`,
    `|-|${'\t'.repeat(LONG)}x`,
    `- | -${' '.repeat(LONG)}|x`,
  ]) {
    assert.equal(
      fast('table delimiter', () => looksLikeTable(`| a |\n${line}`)),
      false,
    );
  }
  assert.equal(looksLikeTable('| a | b |\n| --- | :-: |'), true);
});

test('the table delimiter row matches what the old pattern matched', () => {
  for (const text of randomTexts([' ', '\t', '|', ':', '-', '--', 'x', ' | '], { count: 5000 })) {
    assert.equal(TABLE_DELIMITER.test(text), OLD_TABLE_DELIMITER.test(text), JSON.stringify(text));
  }
});

test('a link with a long run of blanks inside is checked in linear time', () => {
  const url = `/docs/a${' '.repeat(LONG)}b `;
  const check = fast('link check', () => checkLinkUrl(url));
  assert.equal(check.ok, true);
  assert.equal(checkLinkUrl('  /docs/a  ').href, '/docs/a');
});

test('edge trims with a lookbehind remove what the plain trims removed', () => {
  const pairs = [
    [/^[\u0000- ]+|[\u0000- ]+$/g, /^[\u0000- ]+|(?<![\u0000- ])[\u0000- ]+$/g, [' ', '\u0001', 'a', '\t', 'b c']],
    [/^\n+|\n+$/g, /^\n+|(?<!\n)\n+$/g, ['\n', 'a', ' ', '\n\n', 'b']],
  ];
  for (const [old, linear, alphabet] of pairs) {
    for (const text of randomTexts(alphabet))
      assert.equal(text.replace(linear, ''), text.replace(old, ''), JSON.stringify(text));
  }
});
