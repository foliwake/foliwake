// CONTENT_LINK_NESTED (§5.1, CM-15): a link inside the text of another link
// would render <a> inside <a> (invalid HTML). It is an error at the inner
// link; the page is not rendered and nothing is repaired. Constructs the
// parser does not nest (bracketed link text, an inner inline link) and linked
// images keep rendering as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { assertNoNestedLinks, renderBody } from '../../dist/content/render.js';
import { build, dom, fixtureCwd, page, walkElements } from './helpers.js';

const at = (p) => p.diagnostics.map((d) => `${d.file}:${d.line}:${d.column} ${d.severity} ${d.code}`);

async function sourceLines(source) {
  return (await readFile(path.join(fixtureCwd('nested-links'), 'content', source), 'utf8')).split('\n');
}

const NESTED = [
  // [source, expected diagnostics]
  ['autolink.md', ['content/autolink.md:9:11 error CONTENT_LINK_NESTED']], // [a <https://e.com> b](/y)
  ['emphasis.md', ['content/emphasis.md:9:5 error CONTENT_LINK_NESTED']], // [a *<https://e.com>* b](/y)
  ['strong.md', ['content/strong.md:11:6 error CONTENT_LINK_NESTED']], // [**<https://e.com>**](/y), indented
  // emphasis inside strong inside a link, in a block quote in a list; two links on one line
  ['deeper.md', ['content/deeper.md:11:15 error CONTENT_LINK_NESTED', 'content/deeper.md:11:52 error CONTENT_LINK_NESTED']],
  ['reference.md', ['content/reference.md:9:4 error CONTENT_LINK_NESTED']], // [a <https://e.com> b][r]
];

test('a link nested in link text → CONTENT_LINK_NESTED at the inner link; no body, no repair', async () => {
  const site = await build('nested-links');
  for (const [source, expected] of NESTED) {
    const p = page(site, source);
    assert.deepEqual(at(p), expected, source);
    assert.equal(p.body, null, `${source} is not rendered`);
    const lines = await sourceLines(source);
    for (const d of p.diagnostics) {
      assert.equal(lines[d.line - 1][d.column - 1], '<', `${source} ${d.line}:${d.column} points at the inner autolink`);
      assert.equal(d.component, null);
      assert.equal(d.field, null);
      assert.match(d.message, /inside the text of another link/);
      assert.match(d.fix, /Move the inner link out/);
    }
  }
  assert.match(page(site, 'autolink.md').diagnostics[0].message, /"https:\/\/e\.com"/);
  assert.match(page(site, 'deeper.md').diagnostics[0].message, /"mailto:x@e\.com"/);
  // Every CONTENT_LINK_NESTED of the site is one listed above.
  const all = site.diagnostics.filter((d) => d.code === 'CONTENT_LINK_NESTED').length;
  assert.equal(all, NESTED.flatMap(([, expected]) => expected).length + 1); // + lesson.md
});

test('a link nested in lesson body text → CONTENT_LINK_NESTED with the body field and file position', async () => {
  const site = await build('nested-links');
  const p = page(site, 'lesson.md');
  assert.deepEqual(p.diagnostics.map((d) => `${d.line}:${d.column} ${d.code} ${d.component} ${d.field}`), [
    '18:17 CONTENT_LINK_NESTED lesson steps[0].body',
  ]);
  assert.equal((await sourceLines('lesson.md'))[17][16], '<');
  assert.equal(p.body, null);
});

test('ordinary links, linked images and non-nesting bracket text keep rendering unchanged', async () => {
  const p = page(await build('nested-links'), 'allowed.md');
  assert.deepEqual(p.diagnostics, []);
  assert.equal(p.body, `<h1>allowed</h1>
<p>An <a href="/y">ordinary link</a>, <a href="https://example.com/x"><em>emphasised</em> and <strong>strong</strong> text</a> and <a href="https://e.com">https://e.com</a>.</p>
<p><a href="/y"><img src="/media/images/road.jpg?w=960" srcset="/media/images/road.jpg?w=480 480w, /media/images/road.jpg?w=960 960w" sizes="(max-width: 68rem) 100vw, 68rem" width="960" height="400" alt="A road" fetchpriority="high"></a></p>
<p>[a <a href="/y">b</a> c](/y)</p>
<p><a href="/y">a [n] c</a></p>
<p>[a <em><a href="/y">b</a></em> c](/y)</p>
<p>[a <a href="/y">b</a> c](/y)</p>`);
  // No <a> anywhere in the output has an <a> ancestor.
  let nested = 0;
  const walk = (node, inside) => {
    const isLink = node.type === 'element' && node.tagName === 'a';
    if (isLink && inside) nested += 1;
    for (const child of node.children ?? []) walk(child, inside || isLink);
  };
  walk(dom(p.body), false);
  assert.equal(nested, 0);
  let images = 0;
  walkElements(dom(p.body), (node, parent) => node.tagName === 'img' && parent?.tagName === 'a' && (images += 1));
  assert.equal(images, 1, 'the linked image stays inside its link');
});

test('defence in depth: a nested <a> that reaches the renderer is a generator bug', () => {
  const position = { start: { line: 1, column: 1, offset: 0 }, end: { line: 1, column: 2, offset: 1 } };
  const inner = { type: 'link', url: 'https://e.com', title: null, children: [{ type: 'text', value: 'e', position }], position };
  const outer = { type: 'link', url: '/y', title: null, children: [{ type: 'emphasis', children: [inner], position }], position };
  const mdast = { type: 'root', children: [{ type: 'paragraph', children: [outer], position }], position };
  assert.throws(() => renderBody(mdast), /Generator bug: a link inside a link/);

  const a = (children) => ({ type: 'element', tagName: 'a', properties: { href: '/y' }, children });
  const section = (children) => ({ type: 'element', tagName: 'section', properties: {}, children });
  // Component-shaped hast: a link deep inside another link.
  assert.throws(() => assertNoNestedLinks({ type: 'root', children: [a([section([a([])])])] }), /a link inside a link/);
  // Sibling links and links inside components are fine.
  assert.doesNotThrow(() => assertNoNestedLinks({ type: 'root', children: [a([]), section([a([]), a([])])] }));
});
