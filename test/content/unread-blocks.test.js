// Block markers a page shows as text: the page renders as before and says so with a warning, at the line of the marker.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { problemsRecord } from '../../dist/content/block-problems.js';
import { buildSite } from '../../dist/content/index.js';
import { parsePack } from '../../dist/content/pack.js';

const NOTE = { label: { en: 'Note' }, fields: [{ name: 'text', type: 'text' }] };
const PACK = parsePack(JSON.stringify({ schema: 'foliwake-blocks/1', blocks: { note: NOTE } })).pack;
assert.ok(PACK?.blocks.has('note'));
const V3 = 'authoring: blocks-v3\n';
const AS_TEXT = 'MARKDOWN_BLOCK_AS_TEXT';

async function render(body, { front = V3, pack = PACK, ...options } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-unread-'));
  try {
    await mkdir(path.join(dir, 'content'), { recursive: true });
    await writeFile(path.join(dir, 'content', 'p.md'), `---\nid: p\npath: /p\ntitle: P\n${front}---\n# T\n\n${body}\n`);
    const built = await buildSite({ cwd: dir, siteBlocks: { pack }, ...options });
    return built.pages[0];
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** `code severity @line:column`, the line counted in the body (1 is its first line). */
const found = ({ diagnostics }, front = V3) => {
  const before = 7 + front.split('\n').length - 1;
  return diagnostics.map((d) => `${d.code} ${d.severity} @${d.line - before}:${d.column}`);
};
const warned = (...places) => places.map((place) => `${AS_TEXT} warning @${place}`);

test('a marker glued to its content, indented, or in a list or quote is shown as text, with a warning', async () => {
  const cases = [
    [':::note\nText.\n:::', '1:1'],
    ['Before\n:::note\nText.\n:::', '2:1'],
    ['  :::note\n\nText.', '1:3'],
    ['> :::note\n>\n> Text.\n>\n> :::', '1:3', '5:3'],
    ['>:::note\n>Text\n>:::', '1:2'],
    ['- :::note\n\n  Text.', '1:3'],
    [':::note\r\nText.\r\n:::', '1:1'],
    [':::note\nText.\n:::\n---', '1:1'],
  ];
  for (const [body, ...places] of cases) {
    const page = await render(body);
    const asText = page.diagnostics.filter(({ code }) => code === AS_TEXT);
    assert.deepEqual(found({ diagnostics: asText }), warned(...places), JSON.stringify(body));
    assert.ok(page.body?.includes(':::note'), 'the page renders as before');
    assert.match(asText[0].fix, /blank line before and after/);
    assert.equal(asText[0].component, 'note');
  }
});

test('a closing marker glued to the content is named beside the error of the unclosed block', async () => {
  const page = await render(':::note\n\nText.\n:::');
  assert.deepEqual(found(page), ['MARKDOWN_BLOCK_UNCLOSED error @1:1', ...warned('4:1')]);
});

test('a page without `authoring` says once that it reads no blocks, and names blocks-v3', async () => {
  const page = await render(':::note\n\nText.\n\n:::\n\n:::note\n\nMore.\n\n:::', { front: '' });
  assert.deepEqual(found(page, ''), warned('1:1'));
  assert.match(page.diagnostics[0].fix, /`authoring: blocks-v3`/);
  assert.match(page.body, /<p>:::note<\/p>/);
  const withDefault = await render(':::note\n\nText.\n\n:::', { front: '', authoringDefault: 'blocks-v3' });
  assert.deepEqual(withDefault.diagnostics, []);
});

test('a name the site does not have counts only with a closing marker further down', async () => {
  assert.deepEqual(found(await render(':::other\nText.\n:::')), warned('1:1'));
  assert.deepEqual(found(await render(':::other\nText.')), []);
  assert.deepEqual(found(await render('Text\n:::\nmore')), []);
  assert.deepEqual(found(await render(':::other\n\nText.\n\n:::', { front: '', pack: null }), ''), warned('1:1'));
});

test('only the end that belongs to a block counts: another `:::` is text', async () => {
  const read = ':::note\n\nText.\n\n:::';
  assert.deepEqual(found(await render(`${read}\n\nProse\n:::\nmore`)), []);
  assert.deepEqual(found(await render(':::note\n\nProse\n:::\nmore.\n\n:::')), []);
  assert.deepEqual(found(await render(`:::other\nProse.\n\n${read}`)), []);
  assert.deepEqual(found(await render('> :::other\n> Quoted.\n\nProse\n:::\nmore')), []);
  assert.deepEqual(found(await render(`:::other\nProse.\n:::\n\n${read}`)), warned('1:1'));
  assert.deepEqual(found(await render(`${read}\n\n:::note\nMore.\n:::\n\nProse\n:::\nmore`)), warned('7:1'));
});

test('code, escaped markers, blocks that are read and other colons say nothing', async () => {
  const quiet = [
    '```\n:::note\nText.\n:::\n```',
    'Look:\n\n    :::note\n    Text.\n    :::',
    'A `code\n:::note\nspan`.\n\nEnd.',
    'Write `:::note` and `:::`.',
    '\\:::note\nText.\n\\:::',
    ':::note\n\nText.\n\n:::',
    'Text ::: more\n:::: note',
  ];
  for (const body of quiet) {
    for (const front of [V3, '']) {
      if (front === '' && body.startsWith(':::')) continue;
      assert.deepEqual((await render(body, { front })).diagnostics, [], JSON.stringify([front, body]));
    }
  }
});

test('the warning is no problem of the code: a preview with it can still be published', async () => {
  const page = await render(':::note\nText.\n:::', { front: '' });
  assert.deepEqual(problemsRecord(page.diagnostics), {});
});

test('an unknown `authoring` is one error that names blocks-v3', async () => {
  const front = 'authoring: blocks\n';
  const page = await render(':::note\n\nText.\n\n:::', { front });
  assert.deepEqual(found(page, front), ['CONTENT_AUTHORING_UNKNOWN error @-3:12']);
  assert.match(page.diagnostics[0].fix, /`authoring: blocks-v3`/);
});
