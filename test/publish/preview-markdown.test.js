// Preview Markdown artifact in the publisher:
// preview-only `markdown` entry field, its object in entryObjectKeys / verifyKept, and the
// inheritance rule for copies of live. Memory store, real publisher.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { entryObjectKeys, markdownKey, withoutMarkdown } from '../../dist/publish/records.js';
import { digestBytes } from '../../dist/shared/canonical.js';
import { cleanupAll, dbIn, helpPage, live, open, readJson, setup, writeContent } from './helpers.js';

after(cleanupAll);

async function previewEntries(store) {
  const ref = await readJson(store, 'refs/preview.json');
  const sr = await readJson(store, `preview/site-releases/${ref.site_release}.json`);
  return { ref, entries: (await readJson(store, `preview/content-releases/${sr.content_release}.json`)).entries };
}

test('entryObjectKeys lists the Markdown object in the entry channel form; withoutMarkdown drops only that field', () => {
  const body = `sha256:${'1'.repeat(64)}`;
  const markdown = `sha256:${'2'.repeat(64)}`;
  const entry = { page_id: 'p', body, metadata: { title: null, description: null, components: [] }, media: ['preview/media/' + '3'.repeat(64) + '.jpg'], source_digest: `sha256:${'4'.repeat(64)}`, markdown };
  assert.deepEqual(entryObjectKeys(entry, 'preview/').at(-1), { key: `preview/markdown/sha256/${'2'.repeat(64)}`, digest: markdown });
  assert.equal(entryObjectKeys(entry, '').at(-1).key, `markdown/sha256/${'2'.repeat(64)}`);
  assert.equal(entryObjectKeys(withoutMarkdown(entry), 'preview/').length, 2);
  assert.equal(markdownKey(markdown), `preview/markdown/sha256/${'2'.repeat(64)}`);
  const { markdown: _m, ...rest } = entry;
  assert.deepEqual(withoutMarkdown(entry), rest);
  assert.equal(withoutMarkdown(rest), rest);
});

test('preview entries carry the exact source Markdown; live entries never do and no Markdown key is written outside preview/', async () => {
  const { ws, store, publisher } = await setup();
  assert.equal((await publisher.publish({ pages: ['home', 'questions'], requestedBy: 'test' })).state, 'committed');
  await writeContent(ws, 'help.md', helpPage('Draft help.'));
  const preview = await publisher.preview({ requestedBy: 'test' });
  assert.equal(preview.state, 'done');
  const { entries, ref } = await previewEntries(store);
  for (const [file, pagePath] of [['index.md', '/'], ['questions.md', '/questions'], ['help.md', '/help']]) {
    const bytes = await readFile(path.join(ws, 'content', file));
    assert.equal(entries[pagePath].markdown, digestBytes(bytes), pagePath);
    const object = await store.get(markdownKey(entries[pagePath].markdown));
    assert.deepEqual(object.body, bytes);
    assert.equal(object.contentType, 'text/markdown; charset=utf-8');
  }
  const published = await publisher.publish({ pages: ['help'], requestedBy: 'test', expect: { preview: ref.site_release } });
  assert.equal(published.state, 'committed', JSON.stringify(published));
  for (const entry of Object.values((await live(store)).cr.entries)) assert.equal(entry.markdown, undefined);
  assert.deepEqual(store.keys().filter((key) => key.includes('markdown/') && !key.startsWith('preview/markdown/sha256/')), []);
  publisher.close();
});

test('a copy of live inherits Markdown only with the same source_digest; a Markdown-only difference is never shown as the live page source', async () => {
  const { ws, store, publisher } = await setup();
  assert.equal((await publisher.publish({ pages: ['home', 'questions', 'help'], requestedBy: 'test' })).state, 'committed');
  // home: a source edit that renders identically (a trailing blank line) — same entryDigest, other source_digest.
  const home = await readFile(path.join(ws, 'content', 'index.md'), 'utf8');
  await writeContent(ws, 'index.md', `${home}\n\n`);
  assert.equal((await publisher.preview({ requestedBy: 'test' })).state, 'done');
  const full = await previewEntries(store);
  const liveHome = (await live(store)).cr.entries['/'];
  assert.equal(full.entries['/'].body, liveHome.body, 'renders identically');
  assert.notEqual(full.entries['/'].source_digest, liveHome.source_digest);
  assert.ok(full.entries['/'].markdown);
  assert.ok(full.entries['/questions'].markdown);
  // A selected update of help: home and questions become copies of live.
  await writeContent(ws, 'help.md', helpPage('Edited help.'));
  assert.equal((await publisher.preview({ pages: ['help'], requestedBy: 'test' })).state, 'done');
  const updated = await previewEntries(store);
  assert.equal(updated.entries['/'].markdown, undefined, 'source_digest differs from live: not inherited (the .md URL reports unavailable)');
  assert.equal(updated.entries['/questions'].markdown, full.entries['/questions'].markdown, 'same source as live: inherited');
  assert.ok(updated.entries['/help'].markdown);
  publisher.close();
});

// A base preview another state database committed (another server's, a restored database's): its objects are
// verified one by one. One this database committed is trusted (the test after these two).
test('a kept or inherited entry whose Markdown object is missing refuses the update when another database committed the base; the preview is unchanged', async () => {
  const { ws, store, publisher } = await setup();
  assert.equal((await publisher.publish({ pages: ['home', 'questions'], requestedBy: 'test' })).state, 'committed');
  await writeContent(ws, 'help.md', helpPage('Draft help.'));
  assert.equal((await publisher.preview({ requestedBy: 'test' })).state, 'done');
  const before = await previewEntries(store);
  const hidden = markdownKey(before.entries['/questions'].markdown); // a copy of live: inherited on the next update
  publisher.close();
  const lossy = { ...store, kind: store.kind, get: (key) => (key === hidden ? Promise.resolve({ status: 'missing' }) : store.get(key)) };
  const second = await open(ws, lossy, { dbPath: dbIn(ws, 'other.sqlite') });
  await writeContent(ws, 'index.md', (await readFile(path.join(ws, 'content', 'index.md'), 'utf8')).replace('ordinary paragraph', 'ordinary edited paragraph'));
  const result = await second.preview({ pages: ['home'], requestedBy: 'test' });
  assert.equal(result.state, 'failed', JSON.stringify(result));
  assert.equal(result.code, 'PUBLISH_PREVIEW_OBJECT_MISSING');
  assert.deepEqual((await previewEntries(store)).ref, before.ref);
  second.close();
});

test('with several missing Markdown objects of a base another database committed, the refusal names the same page whichever check finishes first (input order, not latency)', async () => {
  const { ws, store, publisher } = await setup();
  assert.equal((await publisher.publish({ pages: ['home', 'questions', 'help'], requestedBy: 'test' })).state, 'committed');
  assert.equal((await publisher.preview({ requestedBy: 'test' })).state, 'done');
  const before = await previewEntries(store);
  const keys = ['/questions', '/help'].map((p) => markdownKey(before.entries[p].markdown)); // copies of live: inherited next
  publisher.close();
  await writeContent(ws, 'index.md', (await readFile(path.join(ws, 'content', 'index.md'), 'utf8')).replace('ordinary paragraph', 'ordinary edited paragraph'));
  const refusal = async (slow) => {
    const delay = (key) => new Promise((resolve) => setTimeout(resolve, key === slow ? 60 : 0));
    const lossy = { ...store, kind: store.kind, get: async (key) => (keys.includes(key) ? (await delay(key), { status: 'missing' }) : store.get(key)) };
    const second = await open(ws, lossy, { dbPath: dbIn(ws, `other-${slow === keys[0] ? 0 : 1}.sqlite`) });
    const result = await second.preview({ pages: ['home'], requestedBy: 'test' });
    second.close();
    assert.equal(result.code, 'PUBLISH_PREVIEW_OBJECT_MISSING', JSON.stringify(result));
    return result.message;
  };
  assert.equal(await refusal(keys[0]), await refusal(keys[1]));
  assert.deepEqual((await previewEntries(store)).ref, before.ref);
});

test('a base preview this database committed is trusted: copies of live and their inherited Markdown are not read again', async () => {
  const { ws, store, publisher } = await setup();
  assert.equal((await publisher.publish({ pages: ['home', 'questions', 'help'], requestedBy: 'test' })).state, 'committed');
  assert.equal((await publisher.preview({ requestedBy: 'test' })).state, 'done');
  const before = await previewEntries(store);
  publisher.close();
  const reads = [];
  const counting = { ...store, kind: store.kind, get: (key) => (reads.push(key), store.get(key)) };
  const same = await open(ws, counting);
  await writeContent(ws, 'index.md', (await readFile(path.join(ws, 'content', 'index.md'), 'utf8')).replace('ordinary paragraph', 'ordinary edited paragraph'));
  const result = await same.preview({ pages: ['home'], requestedBy: 'test' });
  same.close();
  assert.equal(result.state, 'done', JSON.stringify(result));
  const after = await previewEntries(store);
  const copies = ['/questions', '/help'];
  for (const page of copies) assert.deepEqual(after.entries[page], before.entries[page], `${page} is the same copy of live`);
  const objects = copies.flatMap((page) => entryObjectKeys(before.entries[page], 'preview/').map((o) => o.key));
  const liveObjects = copies.flatMap((page) => entryObjectKeys(withoutMarkdown(before.entries[page]), 'preview/').map((o) => o.key.slice('preview/'.length)));
  assert.ok(objects.length >= 4, 'bodies and Markdown of both copies');
  assert.deepEqual(reads.filter((key) => objects.includes(key) || liveObjects.includes(key)), [], 'no copy of live, live object or inherited Markdown was read');
});
