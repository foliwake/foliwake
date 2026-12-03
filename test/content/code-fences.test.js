// F12 ordinary code and component fence rules (§3.3, §3.5).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build, dom, page } from './helpers.js';

const at = (p) => p.diagnostics.map((d) => `${d.line}:${d.column} ${d.code}`);

test('F12 yaml fence → <pre><code class="language-yaml">, no component, no diagnostic', async () => {
  const p = page(await build('f12'), 'yaml.md');
  assert.deepEqual(p.diagnostics, []);
  assert.deepEqual(p.components, []);
  assert.deepEqual(dom(p.body), dom('<h1>Code</h1><pre><code class="language-yaml">name: hero\n</code></pre>'));
  assert.ok(p.body.includes('<pre><code class="language-yaml">name: hero\n</code></pre>'));
});

test('F12 fence without info string and indented code → plain <pre><code>', async () => {
  const site = await build('f12');
  for (const source of ['plain.md', 'indented.md']) {
    const p = page(site, source);
    assert.deepEqual(p.diagnostics, [], source);
    assert.ok(p.body.includes('<pre><code>name: hero\n</code></pre>'), source);
  }
});

test('F12 ```Component → code with class language-Component and COMPONENT_FENCE_CASE warning', async () => {
  const p = page(await build('f12'), 'case.md');
  assert.deepEqual(at(p), ['9:1 COMPONENT_FENCE_CASE']);
  assert.equal(p.diagnostics[0].severity, 'warning');
  assert.deepEqual(p.components, []);
  assert.match(p.body, /<pre><code class="language-Component">name: hero\ntitle: Hi\n<\/code><\/pre>/);
});

test('F12 ```component hero → COMPONENT_FENCE_INFO error', async () => {
  const p = page(await build('f12'), 'info.md');
  assert.deepEqual(at(p), ['9:1 COMPONENT_FENCE_INFO']);
  assert.match(p.diagnostics[0].fix, /name: hero/);
  assert.equal(p.body, null);
});

test('F12 component fence in a list, block quote or indented → COMPONENT_FENCE_NESTED', async () => {
  const site = await build('f12');
  assert.deepEqual(at(page(site, 'nested.md')), ['11:3 COMPONENT_FENCE_NESTED']);
  assert.deepEqual(at(page(site, 'quote.md')), ['9:3 COMPONENT_FENCE_NESTED']);
  assert.deepEqual(at(page(site, 'indented-fence.md')), ['9:3 COMPONENT_FENCE_NESTED']);
  for (const source of ['nested.md', 'quote.md', 'indented-fence.md']) assert.equal(page(site, source).body, null);
});

test('F12 ~~~component with valid hero YAML → same body as F01', async () => {
  const [f12, valid] = await Promise.all([build('f12'), build('site')]);
  const tilde = page(f12, 'tilde.md');
  assert.deepEqual(tilde.components, ['hero']);
  assert.equal(tilde.diagnostics.filter((d) => d.severity === 'error').length, 0);
  assert.equal(tilde.body, page(valid, 'index.md').body);
});

test('a lang outside ^[A-Za-z0-9_+-]+$ renders without a class', async () => {
  const p = page(await build('f12'), 'bad-lang.md');
  assert.deepEqual(p.diagnostics, []);
  assert.ok(p.body.includes('<pre><code>x\n</code></pre>'));
  assert.doesNotMatch(p.body, /class=/);
});
