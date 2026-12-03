// GFM pipe tables in page content (content-components.md §3.6): parse, HTML shape,
// alignment, inline formatting, escaped pipes, the warnings, tables inside blocks
// (still rejected) and the sanitizer keeping the table.
import '../isolate-ledger.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildSite } from '../../dist/content/index.js';
import { parsePack } from '../../dist/content/pack.js';
import { mdastToHast, sanitizeHast, serializeHast } from '../../dist/content/render.js';
import { dom } from './helpers.js';

const CARD = { label: { ru: 'Карточка' }, fields: [{ name: 'title', type: 'heading', level: 3 }, { name: 'text', type: 'text', min: 0 }] };
const PACK = parsePack(JSON.stringify({ schema: 'foliwake-blocks/1', blocks: { card: CARD } })).pack;
const FRONT_MATTER_LINES = 5; // ---, id, path, title, --- (plus one line per front matter addition)

async function render(body, { front = '', pages = {} } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-tables-'));
  try {
    await mkdir(path.join(dir, 'content'), { recursive: true });
    await writeFile(path.join(dir, 'content', 'p.md'), `---\nid: p\npath: /p\ntitle: P\n${front}---\n${body}\n`);
    for (const [name, text] of Object.entries(pages)) await writeFile(path.join(dir, 'content', name), text);
    const built = await buildSite({ cwd: dir, siteBlocks: { pack: PACK } });
    return built.pages.find((p) => p.source === 'p.md');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const OTHER = { 'x.md': '---\nid: x\npath: /x\ntitle: X\n---\n# X\n' };
const found = (page, extraFront = 0) => page.diagnostics.map((d) => `${d.code}@${d.line - FRONT_MATTER_LINES - extraFront}:${d.column} ${d.severity}`);

const BASIC = '# T\n\n| Sign | Meaning | Fine |\n| :--- | :---: | ---: |\n| **Stop** | [rules](/x) | `500` |\n| *Yield* | a \\| b | `x \\| y` |';

test('a pipe table renders as <div data-table><table> with thead/tbody, scope and data-align', async () => {
  const page = await render(BASIC, { pages: OTHER });
  assert.deepEqual(page.diagnostics, []);
  const expected = `<h1>T</h1>
<div data-table><table>
<thead><tr><th scope="col" data-align="left">Sign</th><th scope="col" data-align="center">Meaning</th><th scope="col" data-align="right">Fine</th></tr></thead>
<tbody>
<tr><td data-align="left"><strong>Stop</strong></td><td data-align="center"><a href="/x">rules</a></td><td data-align="right"><code>500</code></td></tr>
<tr><td data-align="left"><em>Yield</em></td><td data-align="center">a | b</td><td data-align="right"><code>x | y</code></td></tr>
</tbody>
</table></div>`;
  assert.deepEqual(dom(page.body), dom(expected));
  assert.doesNotMatch(page.body, /style=|\salign="/);
});

test('columns without alignment have no data-align; a table without outer pipes is a table', async () => {
  const page = await render('# T\n\na | b\n--- | ---\n1 | 2');
  assert.deepEqual(page.diagnostics, []);
  assert.deepEqual(dom(page.body), dom('<h1>T</h1><div data-table><table><thead><tr><th scope="col">a</th><th scope="col">b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table></div>'));
});

test('links in cells are checked like any link; raw HTML in a cell is still an error', async () => {
  const unknown = await render('# T\n\n| a |\n| - |\n| [x](/nowhere) |');
  assert.deepEqual(found(unknown), ['CONTENT_LINK_UNKNOWN_PATH@5:3 warning']);
  const scheme = await render('# T\n\n| a |\n| - |\n| [x](javascript:alert(1)) |');
  assert.deepEqual(found(scheme), ['CONTENT_URL_SCHEME@5:3 error']);
  assert.equal(scheme.body, null);
  const html = await render('# T\n\n| a |\n| - |\n| x<br>y |');
  assert.deepEqual(found(html), ['CONTENT_RAW_HTML@5:4 error']);
});

test('ragged rows are normalised to the header width with a warning per row', async () => {
  const page = await render('# T\n\n| a | b |\n| - | - |\n| 1 |\n| 1 | 2 | 3 |\n| 1 | 2 |');
  assert.deepEqual(found(page), ['CONTENT_TABLE_RAGGED@5:1 warning', 'CONTENT_TABLE_RAGGED@6:9 warning']);
  assert.match(page.diagnostics[0].message, /1 of 2 cells/);
  assert.match(page.diagnostics[1].message, /extra cells are not rendered/);
  const rows = dom(page.body).children[1].children[0].children[1].children;
  assert.deepEqual(rows.map((row) => row.children.length), [2, 2, 2]);
  assert.deepEqual(dom(page.body), dom('<h1>T</h1><div data-table><table><thead><tr><th scope="col">a</th><th scope="col">b</th></tr></thead><tbody><tr><td>1</td><td></td></tr><tr><td>1</td><td>2</td></tr><tr><td>1</td><td>2</td></tr></tbody></table></div>'));
});

test('a header-only table and a table of empty cells are CONTENT_TABLE_EMPTY warnings', async () => {
  const headerOnly = await render('# T\n\n| a | b |\n| - | - |');
  assert.deepEqual(found(headerOnly), ['CONTENT_TABLE_EMPTY@3:1 warning']);
  assert.deepEqual(dom(headerOnly.body), dom('<h1>T</h1><div data-table><table><thead><tr><th scope="col">a</th><th scope="col">b</th></tr></thead></table></div>'));
  const blank = await render('# T\n\n|  |  |\n| - | - |\n|  |  |');
  assert.deepEqual(found(blank), ['CONTENT_TABLE_EMPTY@3:1 warning']);
});

test('text that looks like a table but whose header and --- row disagree is a CONTENT_TABLE_MALFORMED warning', async () => {
  const page = await render('# T\n\n| a | b |\n| - |\n| 1 | 2 |');
  assert.deepEqual(found(page), ['CONTENT_TABLE_MALFORMED@3:1 warning']);
  assert.doesNotMatch(page.body, /<table/);
  // An ordinary paragraph with a pipe is not reported.
  assert.deepEqual((await render('# T\n\na | b\nnext line')).diagnostics, []);
});

test('tables in block quotes render too; sections (blocks-v3) do not split a table', async () => {
  const quoted = await render('# T\n\n> | a |\n> | - |\n> | 1 |');
  assert.deepEqual(quoted.diagnostics, []);
  assert.match(quoted.body, /<blockquote>\s*<div data-table>\s*<table>/);
  const v3 = await render('# T\n\n| a |\n|---|\n| 1 |\n\n---\n\nB', { front: 'authoring: blocks-v3\n' });
  assert.deepEqual(v3.diagnostics, []);
  assert.equal((v3.body.match(/<section data-section/g) ?? []).length, 2);
  assert.match(v3.body, /<section data-section>\s*<h1>T<\/h1>\s*<div data-table>/);
});

test('a table inside a block is still rejected: blocks-v1 MARKDOWN_BLOCK_UNSUPPORTED, site blocks BLOCKS_CONTENT_UNEXPECTED', async () => {
  const v1 = await render('# T\n\n:::hero\n\n## H\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n:::', { front: 'authoring: blocks-v1\n' });
  assert.deepEqual(found(v1, 1).filter((k) => k.includes('error')), ['MARKDOWN_BLOCK_UNSUPPORTED@7:1 error']);
  assert.equal(v1.body, null);
  for (const dialect of ['blocks-v2', 'blocks-v3']) {
    const page = await render('# T\n\n:::card\n\n### H\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n:::', { front: `authoring: ${dialect}\n` });
    const errors = page.diagnostics.filter((d) => d.severity === 'error');
    assert.deepEqual(errors.map((d) => `${d.code}@${d.line - FRONT_MATTER_LINES - 1}:${d.column}`), ['BLOCKS_CONTENT_UNEXPECTED@7:1'], dialect);
    assert.match(errors[0].message, /Tables are not supported in blocks/, dialect);
    assert.equal(page.body, null, dialect);
  }
});

test('the sanitizer keeps the generated table (contracts 1 and 2) and strips what the generator never emits', async () => {
  for (const front of ['', 'authoring: blocks-v3\n']) {
    const page = await render(BASIC, { front, pages: OTHER });
    assert.deepEqual(page.diagnostics, []);
    assert.match(page.body, /<div data-table>/); // renderBody throws if the sanitizer changed anything
  }
  const hast = mdastToHast({
    type: 'root',
    children: [{ type: 'table', align: ['left'], children: [{ type: 'tableRow', children: [{ type: 'tableCell', children: [{ type: 'text', value: 'a' }] }] }] }],
  });
  for (const contract of [1, 2]) assert.equal(serializeHast(sanitizeHast(hast, contract)), serializeHast(hast), `contract ${contract}`);
  const forged = { type: 'root', children: [{ type: 'element', tagName: 'table', properties: { style: 'x' }, children: [{ type: 'element', tagName: 'tbody', properties: {}, children: [{ type: 'element', tagName: 'tr', properties: {}, children: [{ type: 'element', tagName: 'td', properties: { align: 'left', dataAlign: 'justify', colSpan: 2 }, children: [] }] }] }] }] };
  assert.equal(serializeHast(sanitizeHast(forged, 2)), '<table><tbody><tr><td></td></tr></tbody></table>');
});
