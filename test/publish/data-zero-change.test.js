// Zero change for pages and sites without data files: the page input digest of a page without data is
// the record it always was; a publisher with the `data` setting publishes pages that link no data file exactly as a
// publisher without it (same entries, same store reads and writes); and a publisher without the setting makes no
// release size check (it cannot refuse anything).
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { digestBytes, digestRecord } from '../../dist/shared/canonical.js';
import { pageInputDigest } from '../../dist/shared/page-inputs.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, fakeClock, live, makeWorkspace, open } from './helpers.js';

after(cleanupAll);

test('the page input digest of a page without data files is the record it always was', () => {
  const markdownBytes = new TextEncoder().encode('# Page\n');
  const images = [{ path: 'images/a.png', bytes: new Uint8Array([1, 2, 3]) }];
  const old = digestRecord({
    schema: 'page-inputs/1',
    markdown: digestBytes(markdownBytes),
    images: { 'images/a.png': digestBytes(images[0].bytes) },
  });
  assert.equal(pageInputDigest({ markdownBytes, images }), old);
  assert.equal(pageInputDigest({ markdownBytes, images, data: [] }), old);
  const data = [{ path: 'd.geojson', digest: digestBytes(images[0].bytes) }];
  const withData = pageInputDigest({ markdownBytes, images, data });
  assert.notEqual(withData, old);
  const expected = digestRecord({
    schema: 'page-inputs/1',
    markdown: digestBytes(markdownBytes),
    images: { 'images/a.png': digestBytes(images[0].bytes) },
    data: { 'd.geojson': data[0].digest },
  });
  assert.equal(withData, expected, 'a data input is recorded as the digest of its bytes, as before');
});

// The repository's demo pages published by a fresh publisher; the store's operations and the live entries.
async function publishDemo(options) {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const clock = fakeClock();
  const publisher = await open(ws, store, { now: clock.now, ...options });
  try {
    assert.ok(['committed', 'done'].includes((await publisher.init({ requestedBy: 'test' })).state));
    const from = store.log.length;
    const out = await publisher.publish({ pages: ['home', 'questions', 'help'], requestedBy: 'test' });
    assert.equal(out.state, 'committed', JSON.stringify(out));
    const operations = store.log
      .slice(from)
      .map(([op, key]) => `${op} ${key.replace(/sr_[0-9a-f]+|op_[0-9a-f]+/g, 'ID')}`);
    return { entries: (await live(store)).cr.entries, operations };
  } finally {
    publisher.close();
  }
}

test('pages without data links publish the same with and without the data setting', async () => {
  const plain = await publishDemo({});
  const withData = await publishDemo({ data: { allow: ['.csv'], maxReleaseBytes: 1 } });
  assert.deepEqual(withData.entries, plain.entries);
  for (const entry of Object.values(plain.entries)) assert.equal('data' in entry.metadata, false);
  assert.deepEqual(withData.operations, plain.operations, 'the same store reads and writes, in the same order');
});
