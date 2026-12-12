// Document text read by the source plugins is scanned in linear time: a Google Docs cell, heading or
// link of 100 000 characters, or a Drupal body with thousands of line breaks, cannot block the event loop.
// The rewritten scans give exactly what the old patterns gave on ordinary text.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parsePack } from '../../dist/content/pack.js';
import { sourceBlocksOf } from '../../dist/sources/source-blocks.js';
import { convertDocument } from '../../plugins/google-docs/dist/blocks/convert-document.js';
import { ID_SUFFIX, takeId } from '../../plugins/google-docs/dist/blocks/inline.js';
import { hardBreaks, spaceAround, trimmedLines } from '../../plugins/google-docs/dist/blanks.js';
import { renderSegments } from '../../plugins/google-docs/dist/convert.js';
import {
  containsTemporaryAccessUrl,
  isTemporaryAccessUrl,
  redactTemporaryUrls,
} from '../../plugins/google-docs/dist/urls.js';
import { LONG, fast, linearGrowth, matchOf, randomTexts } from '../helpers/linear-time.js';
import { convertModule, htmlModule } from './drupal/helpers.js';
import { DocBuilder } from './google-drive-markdown/docs-helpers.js';
import { fixtureText } from './google-docs/helpers.js';

const BLOCKS = sourceBlocksOf(parsePack(fixtureText('lesson-blocks.json')).pack);
const URL_IN_TEXT = /\b(?:https?:)?\/\/[^\s<>"'`)\]]+/gi;
const OLD_ID_SUFFIX = /[ \t\u000b]*\{#([A-Za-z][A-Za-z0-9_-]{0,63})\}[ \t\u000b]*$/;

function oldRedactTemporaryUrls(text) {
  return text
    .replace(URL_IN_TEXT, (url) => (isTemporaryAccessUrl(url) ? '[temporary URL removed]' : url))
    .replace(/[^\s<>"'`]*googleusercontent\.com[^\s<>"'`]*/gi, '[temporary URL removed]');
}

const segment = (text, link = null) => ({ kind: 'text', text, bold: false, italic: false, link });

function blockTableErrors(opener, rows) {
  const doc = new DocBuilder().title('Урок');
  doc.heading(2, 'Слайд {#s1}');
  doc.table([['block', opener], ...rows]);
  const tab = doc.json().tabs[0].documentTab;
  const converted = convertDocument({
    documentId: 'doc1',
    tabId: 't.0',
    tab,
    images: new Map(),
    blocks: BLOCKS,
    fallbackTitle: 'ru',
    authoringDefault: 'blocks-v3',
  });
  return converted.errors.map((error) => error.message);
}

test('google-docs: redacting a long text without spaces is linear', () => {
  for (const char of ['x', 'é', '.']) {
    const text = char.repeat(LONG);
    assert.equal(
      fast(`redact ${char}`, () => redactTemporaryUrls(text)),
      text,
    );
  }
  const url = `https://lh3.googleusercontent.com/${'a'.repeat(LONG)}`;
  assert.equal(
    fast('redact one long URL', () => redactTemporaryUrls(`see ${url} now`)),
    'see [temporary URL removed] now',
  );
});

test('google-docs: redaction removes what the old patterns removed', () => {
  const alphabet = [
    'a',
    ' ',
    '"',
    '<',
    '.',
    '/',
    'https://',
    'googleusercontent.com',
    'GoogleUserContent.COM',
    '?sig=1',
    '\n',
    'lh3.',
  ];
  for (const text of randomTexts(alphabet)) {
    assert.equal(redactTemporaryUrls(text), oldRedactTemporaryUrls(text), JSON.stringify(text));
  }
  assert.equal(containsTemporaryAccessUrl('https://lh3.googleusercontent.com/x'), true);
});

test('google-docs: a block table quotes at most 200 characters of a cell in its errors', () => {
  const long = 'x'.repeat(LONG);
  const messages = fast('block table errors', () => [
    ...blockTableErrors(`${long}!`, []),
    ...blockTableErrors('takeaway', [[long, 'a']]),
  ]);
  assert.equal(messages.length, 2);
  for (const message of messages) {
    assert.ok(message.length < 400, `${message.length} characters`);
    assert.match(message, /"x{200}…"/);
    fast('redact the error', () => redactTemporaryUrls(message));
  }
  assert.deepEqual(blockTableErrors('takeaway', [['Цитата', 'x']]), [
    'Row 2: "Цитата" is not a field of block "takeaway".',
  ]);
});

test('google-docs: a trailing `{#id}` after a long run of blanks is found in linear time', () => {
  for (const blank of [' ', '\t', '\u000b']) {
    const text = `a${blank.repeat(LONG)}b {#x}`;
    assert.equal(fast(`takeId ${JSON.stringify(blank)}`, () => takeId([segment(text)])).id, 'x');
  }
  for (const text of randomTexts([' ', '\t', '\u000b', 'a', '{#', 'x1', '}', '{', '1'])) {
    assert.deepEqual(matchOf(ID_SUFFIX, text), matchOf(OLD_ID_SUFFIX, text), JSON.stringify(text));
  }
});

test('google-docs: a paragraph or link with long runs of blanks renders in linear time', () => {
  for (const blank of [' ', '\t']) {
    const text = `a${blank.repeat(LONG)}b`;
    fast(`paragraph ${JSON.stringify(blank)}`, () => renderSegments([segment(text)], false));
    fast(`line break ${JSON.stringify(blank)}`, () =>
      renderSegments([segment(`${text}\u000b${blank.repeat(LONG)}c`)], false),
    );
    fast(`link ${JSON.stringify(blank)}`, () => renderSegments([segment(text, 'https://example.org/')], false));
  }
});

test('google-docs: blanks around line breaks, lines and links are handled as before', () => {
  for (const text of randomTexts([' ', '\t', '\u000b', '\n', 'a', 'b c', ' '])) {
    assert.equal(hardBreaks(text), text.replace(/[ \t]*\u000b[ \t]*/g, '\\\n'), JSON.stringify(text));
    const lines = text.split('\n').map((line) => line.replace(/^[ \t]+/, '').replace(/[ \t]+$/, ''));
    assert.equal(trimmedLines(text), lines.join('\n'), JSON.stringify(text));
    const [, lead = '', core = '', tail = ''] = text.match(/^(\s*)([\s\S]*?)(\s*)$/) ?? [];
    assert.deepEqual(spaceAround(text), [lead, core, tail], JSON.stringify(text));
  }
});

test('drupal: a body with thousands of line breaks converts in linear time', () => {
  const context = {
    embed: () => ({ ok: false, code: 'X', message: 'x' }),
    link: ({ href }) => ({ ok: true, url: href }),
  };
  // A growth ratio, not an absolute limit: the quadratic form took 0.4 s for 40 000 line breaks on an idle
  // machine (well under a limit a loaded full-suite run needs) but 3.8 s for 80 000.
  const html = (/** @type {number} */ breaks) => `<p>${'a <br>'.repeat(breaks)}b</p>`;
  const converted = linearGrowth('drupal <br>', html, 40_000, (body) =>
    convertModule.toMarkdown(htmlModule.parseFragment(body).children, context),
  );
  assert.equal(converted.ok, true);
  const markdown = converted.blocks.map((block) => block.markdown).join('\n\n');
  assert.ok(markdown.startsWith('a\\\na\\\n'), markdown.slice(0, 20));
});
