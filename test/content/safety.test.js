// F13 malicious author text, AC2 content safety, sanitizer invariant and
// structural body rules (§4.1, §6).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fromHtml } from 'hast-util-from-html';
import { toHtml } from 'hast-util-to-html';
import { SANITIZE_SCHEMA, sanitizeHast } from '../../dist/content/render.js';
import { build, codes, dom, page, walkElements } from './helpers.js';

const at = (p) => p.diagnostics.map((d) => `${d.line}:${d.column} ${d.code}`);

function textContent(node) {
  if (node.type === 'text') return node.value;
  return (node.children ?? []).map(textContent).join('');
}

function findField(tree, field) {
  let found = null;
  walkElements(tree, (node) => {
    if (!found && node.properties.dataField === field) found = node;
  });
  return found;
}

test('F13 hero title "<script>…" is escaped text, no element is created', async () => {
  const p = page(await build('f13'), 'script-title.md');
  assert.deepEqual(p.diagnostics, []);
  const title = findField(dom(p.body), 'title');
  assert.equal(title.tagName, 'h2');
  assert.equal(textContent(title), '<script>alert(1)</script>');
  assert.deepEqual(title.children.map((c) => c.type), ['text']);
  assert.doesNotMatch(p.body, /<script/i);
});

test('F13 hero alt with quotes stays one alt attribute; no onerror attribute', async () => {
  const p = page(await build('f13'), 'alt-attr.md');
  assert.deepEqual(p.diagnostics, []);
  const image = findField(dom(p.body), 'image');
  assert.deepEqual(Object.keys(image.properties).sort(), ['alt', 'dataField', 'fetchPriority', 'height', 'sizes', 'src', 'srcSet', 'width']);
  assert.equal(image.properties.alt, '" onerror="alert(1)');
});

test('F13 accordion answer with Markdown and javascript: stays literal text', async () => {
  const p = page(await build('f13'), 'answer-literal.md');
  assert.deepEqual(p.diagnostics, []);
  const answer = findField(dom(p.body), 'answer');
  assert.equal(textContent(answer), '**not bold** [x](javascript:alert(1))');
  assert.doesNotMatch(p.body, /<a |<strong/);
});

test('F13 raw HTML → CONTENT_RAW_HTML at the HTML node', async () => {
  const site = await build('f13');
  assert.deepEqual(at(page(site, 'raw-img.md')), ['9:6 CONTENT_RAW_HTML']);
  assert.deepEqual(at(page(site, 'raw-div.md')), ['9:1 CONTENT_RAW_HTML']);
  assert.equal(page(site, 'raw-img.md').body, null);
});

test('F13 javascript:, mixed case, char-ref-whitespace and other schemes → CONTENT_URL_SCHEME', async () => {
  const site = await build('f13');
  assert.deepEqual(at(page(site, 'js-links.md')), ['9:1 CONTENT_URL_SCHEME', '11:1 CONTENT_URL_SCHEME', '13:1 CONTENT_URL_SCHEME']);
  assert.deepEqual(codes(page(site, 'data-link.md').diagnostics), ['CONTENT_URL_SCHEME', 'CONTENT_URL_SCHEME', 'CONTENT_URL_SCHEME']);
  assert.deepEqual(at(page(site, 'protocol-relative.md')), ['9:1 CONTENT_URL_SCHEME', '11:1 CONTENT_URL_SCHEME']);
  assert.match(page(site, 'protocol-relative.md').diagnostics[0].fix, /https:\/\/evil\.example\/x/);
  for (const source of ['js-links.md', 'data-link.md', 'protocol-relative.md']) assert.equal(page(site, source).body, null);
});

test('allowed links: http(s), mailto, tel, relative, fragment, autolink', async () => {
  const p = page(await build('f13'), 'allowed-links.md');
  assert.deepEqual(p.diagnostics, []);
  const hrefs = [];
  walkElements(dom(p.body), (node) => node.tagName === 'a' && hrefs.push(node.properties.href));
  assert.deepEqual(hrefs, [
    'https://example.com/x', 'mailto:a@example.com', 'tel:+123', '../x', '#top', '/media/images/road.jpg', 'https://example.com',
  ]);
});

test('F13 character references are ordinary escaped text', async () => {
  const p = page(await build('f13'), 'entities.md');
  assert.deepEqual(p.diagnostics, []);
  const paragraph = dom(p.body).children.find((n) => n.tagName === 'p');
  assert.equal(textContent(paragraph), '<b>hi</b>');
  assert.deepEqual(paragraph.children.map((c) => c.type), ['text']);
});

test('F13 YAML tags, anchors/aliases, merge keys and multiple documents → YAML_UNSUPPORTED', async () => {
  const site = await build('f13');
  assert.deepEqual(at(page(site, 'tag-js.md')), ['11:8 YAML_UNSUPPORTED']);
  assert.deepEqual(at(page(site, 'tag-custom.md')), ['11:8 YAML_UNSUPPORTED']);
  const anchor = page(site, 'anchor.md').diagnostics;
  assert.ok(anchor.length >= 1 && anchor.every((d) => d.code === 'YAML_UNSUPPORTED'));
  assert.deepEqual([anchor[0].line, anchor[0].column], [12, 4]); // the first anchor `&x`
  assert.match(anchor[0].message, /anchor/);
  assert.deepEqual(at(page(site, 'merge-key.md')), ['12:1 YAML_UNSUPPORTED']);
  assert.deepEqual(at(page(site, 'multi-doc.md')), ['12:1 YAML_UNSUPPORTED']);
  for (const source of ['tag-js.md', 'tag-custom.md', 'anchor.md', 'merge-key.md', 'multi-doc.md']) {
    assert.equal(page(site, source).body, null);
  }
});

test('F13 front matter title with markup is kept as literal metadata text', async () => {
  const p = page(await build('f13'), 'fm-title.md');
  assert.deepEqual(p.diagnostics, []);
  assert.equal(p.title, '</title><script>x</script>');
  assert.equal(p.body, '<h1>Attack</h1>');
});

test('F13 injected component name → COMPONENT_NAME_UNKNOWN, never rendered', async () => {
  const p = page(await build('f13'), 'name-inject.md');
  assert.deepEqual(at(p), ['10:7 COMPONENT_NAME_UNKNOWN']);
  assert.equal(p.diagnostics[0].component, null);
  assert.deepEqual(p.components, []);
  assert.equal(p.body, null);
});

test('AC2: reordered named fields keep their meaning (F03 equals F01)', async () => {
  const [f01, f03] = await Promise.all([build('site'), build('f03')]);
  assert.equal(page(f03, 'index.md').body, page(f01, 'index.md').body);
});

test('AC2: unknown, duplicate, missing and wrong-type values fail clearly with no body', async () => {
  const cases = [
    ['f04', 'questions.md', 'YAML_DUPLICATE_KEY'],
    ['f05', 'questions.md', 'COMPONENT_FIELD_UNKNOWN'],
    ['f06', 'index.md', 'COMPONENT_FIELD_MISSING'],
    ['f07', 'index.md', 'COMPONENT_FIELD_TYPE'],
    ['f07', 'questions.md', 'COMPONENT_FIELD_TYPE'],
  ];
  for (const [fixture, source, code] of cases) {
    const p = page(await build(fixture), source);
    assert.equal(p.body, null, `${fixture}/${source}`);
    assert.ok(p.diagnostics.some((d) => d.code === code && d.fix), `${fixture}/${source} ${code}`);
  }
});

test('AC2: a prose line inserted between component fields is an error, not a silent mapping', async () => {
  const site = await build('ac2');
  const inserted = page(site, 'inserted-line.md');
  assert.deepEqual(at(inserted), ['12:1 YAML_SYNTAX']);
  assert.equal(inserted.diagnostics[0].component, 'hero');
  assert.equal(inserted.body, null);
  assert.deepEqual(at(page(site, 'missing-name.md')), ['10:1 COMPONENT_NAME_MISSING']);
  assert.deepEqual(at(page(site, 'empty-fields.md')), [
    '11:8 COMPONENT_FIELD_EMPTY',
    '12:8 COMPONENT_LIST_EMPTY',
    '17:1 COMPONENT_FIELD_MISSING',
    '18:13 COMPONENT_FIELD_TYPE',
    '21:1 COMPONENT_NOT_MAPPING',
  ]);
  const notMapping = page(site, 'item-not-mapping.md').diagnostics;
  assert.deepEqual(notMapping.map((d) => `${d.line}:${d.column} ${d.code} ${d.field}`), [
    '12:5 COMPONENT_FIELD_TYPE items[0]',
    '15:7 COMPONENT_FIELD_TYPE items[1].answer',
  ]);
});

test('AC2: prose between components stays prose (F11)', async () => {
  const p = page(await build('site'), 'help.md');
  const tree = dom(p.body);
  const prose = tree.children.find((n) => n.tagName === 'p');
  assert.equal(textContent(prose), 'Prose between components stays prose.');
  assert.equal(prose.properties.dataField, undefined);
  // The paragraph sits between the two accordion sections, outside both.
  const order = tree.children.map((n) => n.properties.dataComponent ?? n.tagName);
  assert.deepEqual(order, ['h1', 'hero', 'h2', 'accordion', 'p', 'accordion']);
});

async function validBodies() {
  const bodies = [];
  for (const name of ['site', 'f03', 'f10', 'f12', 'f13', 'f14', 'markdown']) {
    const site = await build(name);
    for (const p of site.pages) if (p.body !== null) bodies.push([`${name}/${p.source}`, p.body]);
  }
  return bodies;
}

test('invariant: running the sanitizer over generator output changes nothing', async () => {
  const bodies = await validBodies();
  assert.ok(bodies.length >= 15);
  for (const [label, body] of bodies) {
    const tree = fromHtml(body, { fragment: true });
    assert.equal(toHtml(sanitizeHast(tree)), toHtml(tree), label);
  }
});

test('the project sanitizer schema is restrictive (defense in depth)', () => {
  const hostile = fromHtml(
    '<section data-component="evil" class="x" id="a" style="color:red" onclick="x()"><script>alert(1)</script>' +
      '<a href="javascript:x" onmouseover="x">l</a><img src="x" onerror="x" title="t"><iframe src="x"></iframe>' +
      '<code class="language-x y">c</code><details open data-item><summary>s</summary></details></section>',
    { fragment: true },
  );
  const html = toHtml(sanitizeHast(hostile));
  assert.doesNotMatch(html, /<script|<iframe|onclick|onerror|onmouseover|style=|id=|javascript:|title=|open|evil/);
  assert.match(html, /<section( class="")?>/);
  assert.match(html, /<code class="language-x">c<\/code>/);
  assert.match(html, /<details data-item(="")?>/);
  assert.deepEqual(SANITIZE_SCHEMA.protocols.href, ['http', 'https', 'mailto', 'tel']);
});

const ALLOWED_TAGS = new Set(SANITIZE_SCHEMA.tagNames);
const ALLOWED_ATTRIBUTES = {
  a: ['href', 'title'],
  // Loading attributes (site setting `media.loading`, render.ts applyImageLoading).
  img: ['src', 'srcSet', 'sizes', 'width', 'height', 'alt', 'dataField', 'loading', 'decoding', 'fetchPriority'],
  ol: ['start'],
  div: ['className', 'dataComponent'],
  code: ['className'],
  details: ['dataItem'],
};

test('bodies contain only allowed elements/attributes; no ids, styles, scripts or events', async () => {
  for (const [label, body] of await validBodies()) {
    // Raw check for elements; attributes are checked on the parsed DOM below
    // (attribute *values* may legitimately contain text like ` onerror=`).
    assert.doesNotMatch(body, /<script|<link|<style/i, label);
    walkElements(dom(body), (node) => {
      assert.ok(ALLOWED_TAGS.has(node.tagName), `${label}: <${node.tagName}>`);
      for (const key of Object.keys(node.properties)) {
        const allowed = [...(ALLOWED_ATTRIBUTES[node.tagName] ?? []), 'dataField'];
        assert.ok(allowed.includes(key), `${label}: ${node.tagName}[${key}]`);
      }
      if (node.properties.className && node.tagName === 'code') {
        assert.match(node.properties.className.join(' '), /^language-[A-Za-z0-9_+-]+$/);
      }
      if (node.properties.dataComponent !== undefined) {
        assert.deepEqual(node.properties.className, [node.properties.dataComponent]);
      }
    });
  }
});

test('every data-field element is a direct child of its owner (root or item)', async () => {
  for (const [label, body] of await validBodies()) {
    walkElements(dom(body), (node, parent) => {
      if (node.properties.dataField === undefined) return;
      assert.ok(
        parent && (parent.properties.dataComponent !== undefined || parent.properties.dataItem !== undefined),
        `${label}: data-field="${node.properties.dataField}" parent is <${parent?.tagName}>`,
      );
      if (node.properties.dataItem !== undefined) assert.equal(parent.properties.dataField, 'items');
    });
    walkElements(dom(body), (node, parent) => {
      if (node.properties.dataItem !== undefined) {
        assert.equal(node.tagName, 'details', label);
        assert.equal(parent.properties.dataField, 'items', label);
      }
    });
  }
});
