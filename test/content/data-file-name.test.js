// `data-file-name` of a data link (src/content/data-link-html.ts): the base name of the linked source file, as it is
// on disk. Names are author text: quotes, markup, entities, Unicode and percent-escapes reach a block unchanged and
// cannot add an attribute; an author cannot set the attribute himself; behind a pointer it is the file's own name.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { fromHtml } from 'hast-util-from-html';
import rehypeSanitize from 'rehype-sanitize';

import { withDataAllowances } from '../../dist/content/data-link-html.js';
import { pointerBytes } from '../../dist/files/pointer.js';
import { TROOPS, buildPage, errors, pageText } from './data-helpers.js';

/** Every `<a>` of the HTML as a browser reads it. */
function linksOf(html) {
  const links = [];
  const walk = (node) => {
    if (node.tagName === 'a') links.push(node.properties);
    for (const child of node.children ?? []) walk(child);
  };
  walk(fromHtml(html, { fragment: true }));
  return links;
}

async function linksOfPage(body, files) {
  const page = await buildPage({ 'p.md': pageText(body), ...files });
  assert.deepEqual(errors(page), []);
  return linksOf(page.body);
}

test('the name is read back as it is on disk: spaces, Unicode, percent, quotes, markup, entities', async () => {
  const names = [
    'two words.geojson',
    'карта №1.geojson',
    'café 日本.geojson',
    '100%25.geojson',
    'a" onclick="x.geojson',
    "<b>'`&amp;&quot;.geojson",
  ];
  for (const name of names) {
    const [link, ...others] = await linksOfPage(`[Map](./data/${encodeURIComponent(name)})`, {
      [`data/${name}`]: TROOPS,
    });
    assert.deepEqual(others, []);
    assert.equal(link.dataFileName, name);
    assert.deepEqual(Object.keys(link).sort(), ['dataFile', 'dataFileName', 'href', 'type'], name);
  }
});

test('two linked files are told apart; the folder, also one written as %2F, is never in the name', async () => {
  const links = await linksOfPage('[A](./data/deep/a.geojson) [B](data%2Fdeep%2Fb.geojson)', {
    'data/deep/a.geojson': TROOPS,
    'data/deep/b.geojson': TROOPS,
  });
  assert.deepEqual(
    links.map((link) => link.dataFileName),
    ['a.geojson', 'b.geojson'],
  );
});

test('behind a pointer the name is the file the page links, not the pointer file', async () => {
  const sha256 = createHash('sha256').update('ID3-talk').digest('hex');
  const pointer = pointerBytes({ sha256, bytes: 8, type: 'audio/mpeg' });
  const [link] = await linksOfPage('[Listen](./audio/talk.mp3)', { 'audio/talk.mp3.ptr': pointer });
  assert.equal(link.dataFileName, 'talk.mp3');
});

test('an author cannot set the attribute: raw HTML is refused, a title and a brace list stay text', async () => {
  const troops = { 'data/troops.geojson': TROOPS };
  const raw = '<a href="./data/troops.geojson" data-file-name="forged.geojson">x</a>';
  const refused = await buildPage({ 'p.md': pageText(`${raw} [Army](./data/troops.geojson)`), ...troops });
  assert.equal(errors(refused)[0].code, 'CONTENT_RAW_HTML');
  assert.equal(refused.body, null);

  const title = `'" data-file-name="forged.geojson'`;
  const body = `[Army](./data/troops.geojson ${title}){data-file-name="forged.geojson"} [Other](./other.md)`;
  const [army, other] = await linksOfPage(body, troops);
  assert.equal(army.dataFileName, 'troops.geojson');
  assert.equal(army.title, '" data-file-name="forged.geojson');
  assert.equal('dataFileName' in other, false, 'an ordinary link of the same page has no such attribute');
});

test('the sanitizer allows the attribute on links only, only with data links, and never a path', () => {
  const sanitized = (tagName, name, dataLinks = true) => {
    const schema = { tagNames: ['a', 'p'], attributes: withDataAllowances({ a: [], p: [] }, dataLinks) };
    const element = { type: 'element', tagName, properties: { dataFileName: name }, children: [] };
    const root = { type: 'root', children: [element] };
    return rehypeSanitize(schema)(root).children[0].properties;
  };
  assert.deepEqual(sanitized('a', 'troops.geojson'), { dataFileName: 'troops.geojson' });
  assert.deepEqual(sanitized('a', 'data/troops.geojson'), {});
  assert.deepEqual(sanitized('a', 'data\\troops.geojson'), {});
  assert.deepEqual(sanitized('a', 'a\rb.geojson'), {});
  assert.deepEqual(sanitized('a', 'a\u0085b.geojson'), {});
  assert.deepEqual(sanitized('p', 'troops.geojson'), {});
  assert.deepEqual(sanitized('a', 'troops.geojson', false), {});
});
