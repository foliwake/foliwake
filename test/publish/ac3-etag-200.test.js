// AC3 at scale (releases contract §5 HTML ETag,
// §6.1 selected-page rule): 200 independent pages are live; one page is edited
// and published. Exactly that page is rendered, the other 199 content entries
// are unchanged, and through the real origin the other 199 responses keep their
// ETag and bytes while the edited page's ETag and body change.
// Memory store + real publisher + real origin (startOrigin).
import assert from 'node:assert/strict';
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, live, makeWorkspace, open, writeContent } from './helpers.js';

after(cleanupAll);

const PAGES = 200;
const ids = Array.from({ length: PAGES }, (_, i) => `page-${String(i + 1).padStart(3, '0')}`);

const pageText = (id, text) => `---
id: ${id}
path: /${id}
title: Page ${id}
---

# Page ${id}

${text}
`;

test('AC3: one edit among 200 live pages renders one page; 199 ETags and bodies unchanged through the origin', async (t) => {
  const started = Date.now();
  const store = createMemoryStore();
  const ws = await makeWorkspace();
  // Replace the demo content with 200 independent pages (no links, no images).
  for (const name of await readdir(path.join(ws, 'content'))) await rm(path.join(ws, 'content', name), { recursive: true, force: true });
  for (const id of ids) await writeContent(ws, `${id}.md`, pageText(id, `Original text of ${id}.`));

  const rendered = [];
  const publisher = await open(ws, store, { hooks: { afterSnapshot: (info) => rendered.push(info.rendered) } });
  const server = await startOrigin({ store, site: 'test', channel: 'live', port: 0, log() {} });
  t.after(async () => {
    publisher.close();
    await new Promise((resolve) => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;

  assert.ok(['committed', 'done'].includes((await publisher.init({})).state));
  const first = await publisher.publish({ pages: ids, requestedBy: 'test' });
  assert.ok(['committed', 'done'].includes(first.state), JSON.stringify(first));
  const before = await live(store);
  assert.equal(Object.keys(before.cr.entries).length, PAGES);

  async function snapshotAll() {
    const out = new Map();
    for (const id of ids) {
      const res = await fetch(`${origin}/${id}`);
      assert.equal(res.status, 200, id);
      const etag = res.headers.get('etag');
      assert.match(etag ?? '', /^"h1-[0-9a-f]{64}"$/, `${id} strong h1 ETag`);
      out.set(id, { etag, body: await res.text() });
    }
    return out;
  }
  const responsesBefore = await snapshotAll();

  const edited = 'page-137';
  await writeContent(ws, `${edited}.md`, pageText(edited, 'Edited text of page-137.'));
  rendered.length = 0;
  const purgeMark = publisher.purgeLog().length;
  const mark = store.log.length;
  const second = await publisher.publish({ pages: [edited], requestedBy: 'test' });
  assert.ok(['committed', 'done'].includes(second.state), JSON.stringify(second));
  assert.deepEqual(rendered, [[edited]], 'only the edited page was rendered');

  // Store: one new body blob, one content release, one site release, one CAS.
  const writes = store.log
    .slice(mark)
    .filter(([op]) => op === 'putCreateOnly' || op === 'putIfMatch')
    .map(([, key]) => key);
  assert.equal(writes.filter((k) => k.startsWith('blobs/')).length, 1, `one body uploaded: ${writes.join(', ')}`);
  assert.equal(writes.filter((k) => k.startsWith('content-releases/')).length, 1);
  assert.equal(writes.filter((k) => k === 'refs/live.json').length, 1);

  const afterLive = await live(store);
  assert.equal(afterLive.sr.code_release, before.sr.code_release, 'code unchanged');
  assert.notEqual(afterLive.sr.content_release, before.sr.content_release);
  for (const id of ids) {
    const p = `/${id}`;
    if (id === edited) assert.notDeepEqual(afterLive.cr.entries[p], before.cr.entries[p], 'edited entry changed');
    else assert.deepEqual(afterLive.cr.entries[p], before.cr.entries[p], `${id} entry (body digest, metadata) preserved`);
  }

  // Invalidation names only the edited URL, never all HTML.
  const purges = publisher.purgeLog().slice(purgeMark);
  assert.ok(purges.length >= 1);
  for (const purge of purges) {
    assert.equal(purge.allHtml, false);
    assert.deepEqual(purge.urls, [`/${edited}`]);
  }

  const responsesAfter = await snapshotAll();
  let unchanged = 0;
  for (const id of ids) {
    const a = responsesBefore.get(id);
    const b = responsesAfter.get(id);
    if (id === edited) {
      assert.notEqual(b.etag, a.etag, 'edited page ETag changed');
      assert.match(b.body, /Edited text of page-137/);
      assert.doesNotMatch(b.body, /Original text of page-137/);
    } else {
      assert.equal(b.etag, a.etag, `${id} ETag unchanged`);
      assert.equal(b.body, a.body, `${id} bytes unchanged`);
      unchanged++;
    }
  }
  assert.equal(unchanged, PAGES - 1);

  // A conditional request with the old ETag of an untouched page revalidates.
  const conditional = await fetch(`${origin}/page-001`, { headers: { 'if-none-match': responsesBefore.get('page-001').etag } });
  assert.equal(conditional.status, 304);
  t.diagnostic(`AC3: ${PAGES} pages, 1 edited, ${unchanged} ETags/bodies unchanged; ${Date.now() - started} ms total`);
});
