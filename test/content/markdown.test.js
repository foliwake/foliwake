// CommonMark coverage (§3.1), heading order with component h2s (§3.2), CRLF positions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build, dom, page } from './helpers.js';

const KITCHEN_HTML = `<h1>Setext Title</h1>
<p>Some <em>em</em>, <strong>strong</strong>, <code>code</code>, a <a href="https://example.com" title="T">titled</a> link,
a hard<br>
break and a <a href="/kitchen?q=1" title="Ref title">ref</a> link.</p>
<ol start="3"><li>three</li><li>four</li></ol>
<ul><li><p>a</p></li><li><p>b</p><p>loose</p></li></ul>
<blockquote><p>quote
with <a href="/kitchen#x">link</a></p></blockquote>
<hr>
<h2>Sub</h2>
<pre><code class="language-js">let x = 1 &lt; 2;
</code></pre>`;

test('supported CommonMark constructs render as plain semantic HTML', async () => {
  const p = page(await build('markdown'), 'kitchen.md');
  assert.deepEqual(p.diagnostics, []);
  assert.equal(p.description, 'Everything CommonMark');
  assert.deepEqual(dom(p.body), dom(KITCHEN_HTML));
});

test('a component h2 before the page h1 is a CONTENT_HEADING_SKIP warning', async () => {
  const p = page(await build('markdown'), 'hero-first.md');
  assert.deepEqual(p.diagnostics.map((d) => `${d.line}:${d.column} ${d.code} ${d.severity}`), ['9:8 CONTENT_HEADING_SKIP warning']);
  assert.notEqual(p.body, null);
});

test('CRLF files keep 1-based line/column positions inside component fences', async () => {
  const p = page(await build('markdown'), 'crlf.md');
  assert.deepEqual(p.diagnostics.map((d) => `${d.line}:${d.column} ${d.code} ${d.field}`), [
    '10:1 COMPONENT_FIELD_MISSING title',
    '11:1 COMPONENT_FIELD_UNKNOWN titel',
  ]);
});
