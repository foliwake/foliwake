// A section-only change must show as changed in the admin comparison: plain text strips the
// wrappers, so the comparison also carries a structural summary. A memory store, a real publisher.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { compareStoredPage, htmlToText, sectionSummary } from '../../dist/admin/compare.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, makeWorkspace, open, writeContent } from '../publish/helpers.js';

after(cleanupAll);

const page = (body) => `---\nid: p\npath: /p\ntitle: P\nauthoring: blocks-v3\n---\n${body}\n`;

test('the summary lists each section with its ID, style and other properties, decoded', () => {
  const html = '<section data-section id="a" data-section-style="hero dark" data-section-note="x>y &#x26; &#x22;z&#x22;"><p>T</p></section>\n<section data-section><section data-component="c" class="c"></section></section>';
  assert.deepEqual(sectionSummary(html), ['Section 1: id a, style hero dark, note x>y & "z"', 'Section 2']);
});

test('a page with no sections has no summary, a block root is not a section', () => {
  assert.deepEqual(sectionSummary('<h1>T</h1><section data-component="c" class="c"><p>x</p></section>'), []);
});

test('the text of a value holding `>` does not leak out of the tag', () => {
  assert.equal(htmlToText('<section data-section data-section-note="x>y"><p>T</p></section>'), 'T');
});

async function publishThenPreview(t, liveBody, previewBody) {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  t.after(() => publisher.close());
  await publisher.init({ requestedBy: 'test' });
  await writeContent(ws, 'p.md', page(liveBody));
  const published = await publisher.publish({ pages: ['p'], requestedBy: 'test' });
  assert.equal(published.state, 'committed', JSON.stringify(published));
  await writeContent(ws, 'p.md', page(previewBody));
  const previewed = await publisher.preview({ pages: ['p'], requestedBy: 'test' });
  assert.equal(previewed.state, 'done', JSON.stringify(previewed));
  return compareStoredPage(store, 'p', null);
}

test('a section-only change: equal text, not `same`, and the summaries differ', async (t) => {
  const comparison = await publishThenPreview(
    t,
    '# T\n\nA\n\nB',
    '# T\n\nA\n\n---\n\n:::section-metadata\n\nstyle: dark\n\n:::\n\nB',
  );
  assert.equal(comparison.same, false);
  assert.equal(comparison.live.text, comparison.preview.text, 'the text alone shows nothing');
  assert.deepEqual(comparison.live.sections, ['Section 1']);
  assert.deepEqual(comparison.preview.sections, ['Section 1', 'Section 2: style dark']);
});

test('a metadata-only change: equal text, not `same`, and the summaries differ', async (t) => {
  const comparison = await publishThenPreview(
    t,
    ':::section-metadata\n\nkind: theory\n\n:::\n\n# T',
    ':::section-metadata\n\nkind: practice\n\n:::\n\n# T',
  );
  assert.equal(comparison.same, false);
  assert.equal(comparison.live.text, comparison.preview.text);
  assert.deepEqual(comparison.live.sections, ['Section 1: kind theory']);
  assert.deepEqual(comparison.preview.sections, ['Section 1: kind practice']);
});

test('an unchanged page is `same` with equal summaries', async (t) => {
  const comparison = await publishThenPreview(t, '# T\n\n---\n\nB', '# T\n\n---\n\nB');
  assert.equal(comparison.same, true);
  assert.deepEqual(comparison.live.sections, comparison.preview.sections);
});

test('a side without sections has no `sections` key, so older pages answer as before', async (t) => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  t.after(() => publisher.close());
  await publisher.init({ requestedBy: 'test' });
  await writeContent(ws, 'q.md', '---\nid: q\npath: /q\ntitle: Q\n---\n# Q\n');
  await publisher.publish({ pages: ['q'], requestedBy: 'test' });
  const comparison = await compareStoredPage(store, 'q', null);
  assert.equal(Object.hasOwn(comparison.live, 'sections'), false);
});
