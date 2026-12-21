// Field kinds of site blocks (docs/contracts/content-components.md §4.7): the HTML that marks `items`, `content`
// and `link` fields with `data-field-kind`, and `data-item` on the items, passes the sanitizer of site pages
// (`blocks-v2`, `blocks-v3`) unchanged. Nothing else does: an unknown kind, a kind on another element, and every
// marker on any other page, also one with references or data links, whichever page built its sanitizer first.
// No definition can use the kinds yet, so the HTML here is written by hand, as the contract gives it.
import '../isolate-ledger.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fromHtml } from 'hast-util-from-html';
import { FIELD_KIND_TAGS, ITEM_TAG, fieldKindsByTag } from '../../dist/content/field-kinds.js';
import { parsePack } from '../../dist/content/pack.js';
import { renderBody } from '../../dist/content/render.js';

const SITE_DIALECTS = ['blocks-v2', 'blocks-v3'];

// A tab block: an `items` field whose items hold a heading, a `list` field (its own `li data-item`, one level
// deeper), a `content` field and a repeated `link` field; then a single `link` field outside the items.
const TABS = [
  '<div data-component="tabs" class="tabs">',
  '<div data-field="tabs" data-field-kind="items">',
  '<div data-item>',
  '<h2 data-field="title">Coffee</h2>',
  '<ul data-field="drinks">',
  '<li data-item>Espresso</li>',
  '<li data-item>Macchiato</li>',
  '</ul>',
  '<div data-field="body" data-field-kind="content">',
  '<p>Baked <strong>next door</strong>. Ask for <a href="/allergens">the allergen list</a>.</p>',
  '<ol start="3">',
  '<li>Three<ul><li>Nested</li></ul></li>',
  '</ol>',
  '<h3>More</h3>',
  '<blockquote>',
  '<p>A quote.</p>',
  '</blockquote>',
  '</div>',
  '<div data-field="more">',
  '<p data-field-kind="link"><a href="https://example.com/a">First</a></p>',
  '<p data-field-kind="link"><a href="https://example.com/b" title="B">Second</a></p>',
  '</div>',
  '</div>',
  '<div data-item>',
  '<h2 data-field="title">Tea</h2>',
  '</div>',
  '</div>',
  '<p data-field="source" data-field-kind="link"><a href="https://example.com/map">Open the map</a></p>',
  '</div>',
].join('\n');

/** The page tree of `html` as page.ts hands it over: one prepared block, `data-item` set as the generator sets it. */
function fence(html) {
  const [root] = fromHtml(html, { fragment: true }).children;
  markItems(root);
  return { type: 'root', children: [{ type: 'componentFence', data: { hast: root } }] };
}

/** The generator writes `dataItem: true` (site-blocks.ts), which serializes as a bare `data-item`. */
function markItems(node) {
  if (node.properties?.dataItem === '') node.properties.dataItem = true;
  for (const child of node.children ?? []) markItems(child);
}

/** `html` with its first occurrence of `from` replaced by `to` (the replacement must happen). */
function edited(html, from, to) {
  assert.ok(html.includes(from), `fixture has ${from}`);
  return html.replace(from, to);
}

test('the kinds and the element that carries each: items and content on div, link on p', () => {
  assert.deepEqual(Object.keys(FIELD_KIND_TAGS), ['items', 'content', 'link']);
  assert.deepEqual(
    [...fieldKindsByTag()],
    [
      ['div', ['items', 'content']],
      ['p', ['link']],
    ],
  );
  assert.equal(ITEM_TAG, 'div');
  assert.ok(Object.isFrozen(FIELD_KIND_TAGS));
});

test('items, content, link and repeated links inside an item pass the sanitizer of site pages unchanged', () => {
  for (const dialect of SITE_DIALECTS) {
    assert.equal(renderBody(fence(TABS), ['tabs'], true, { dialect }), TABS, dialect);
  }
});

// Markers without a block root, so that only the marker decides: each alone on HTML that passes every sanitizer.
const BASELINE = '<div>\n<div>\n<p><a href="https://example.com/a">One</a></p>\n</div>\n</div>';
const MARKERS = [
  ['items', '<div>\n<div>', '<div data-field-kind="items">\n<div>'],
  ['content', '<div>\n<div>', '<div data-field-kind="content">\n<div>'],
  ['an item', '<div>\n<div>', '<div>\n<div data-item>'],
  ['link', '<p>', '<p data-field-kind="link">'],
];

/** Pages that are not site pages, with the options that make them use the site schema too. */
const OTHER_PAGES = [
  ['a project page', {}],
  ['a project page with references', { referenceKinds: ['sign'] }],
  ['a project page with data links', { dataLinks: true }],
];

test('the markers stay off every other page: project pages, also with references or data links', () => {
  for (const [page, options] of OTHER_PAGES) {
    assert.equal(renderBody(fence(BASELINE), [], false, options), BASELINE, `${page}: the baseline passes`);
    for (const [marker, from, to] of MARKERS) {
      const html = edited(BASELINE, from, to);
      assert.throws(() => renderBody(fence(html), [], false, options), /sanitizer changed/, `${page}: ${marker}`);
    }
  }
});

test('the markers pass each site page alone, on the same baseline', () => {
  for (const dialect of SITE_DIALECTS) {
    for (const [marker, from, to] of MARKERS) {
      const html = edited(BASELINE, from, to);
      assert.equal(renderBody(fence(html), [], true, { dialect }), html, `${dialect}: ${marker}`);
    }
  }
});

// The sanitizers are cached per options: a site page and a project page with the same options must not share one.
// Each order gets its own reference kind, so each starts with no cached sanitizer.
test('a site page and a project page with the same options keep their own sanitizers, in either order', () => {
  const marked = edited(BASELINE, '<div>\n<div>', '<div data-field-kind="items">\n<div data-item>');
  const site = (options) => assert.equal(renderBody(fence(marked), [], true, options), marked);
  const project = (options) => assert.throws(() => renderBody(fence(marked), [], false, options), /sanitizer/);
  for (const extra of [{}, { dataLinks: true }]) {
    const siteFirst = { referenceKinds: ['first'], ...extra };
    site(siteFirst);
    project(siteFirst);
    const projectFirst = { referenceKinds: ['second'], ...extra };
    project(projectFirst);
    site(projectFirst);
  }
});

test('anything else is refused: an unknown kind, a kind on another element, data-item elsewhere', () => {
  const hostile = [
    ['an unknown kind', 'data-field-kind="items"', 'data-field-kind="entity"'],
    ['an empty kind', 'data-field-kind="items"', 'data-field-kind=""'],
    ['two kinds', 'data-field-kind="items"', 'data-field-kind="items content"'],
    ['link on a div', 'data-field-kind="content"', 'data-field-kind="link"'],
    ['items on a p', 'data-field="source" data-field-kind="link"', 'data-field="source" data-field-kind="items"'],
    ['a kind on a heading', '<h2 data-field="title">Tea', '<h2 data-field="title" data-field-kind="content">Tea'],
    ['data-item on a p', '<p data-field-kind="link"><a href="https://example.com/a">', '<p data-item><a href="#">'],
    ['data-item on a heading', '<h2 data-field="title">Tea', '<h2 data-item>Tea'],
  ];
  for (const [label, from, to] of hostile) {
    const html = edited(TABS, from, to);
    assert.throws(() => renderBody(fence(html), ['tabs'], true), /sanitizer changed/, label);
  }
});

test('no definition can use the kinds yet: their types are unknown to the pack', () => {
  for (const type of Object.keys(FIELD_KIND_TAGS)) {
    const pack = JSON.stringify({ schema: 'foliwake-blocks/1', blocks: { b: { fields: [{ name: 'f', type }] } } });
    const { pack: parsed, issues } = parsePack(pack);
    assert.equal(parsed, null, type);
    assert.match(issues.map((issue) => issue.message).join('\n'), /Unknown field type/, type);
  }
});
