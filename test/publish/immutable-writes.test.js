// R3 P7: the package's immutable-write helpers (foliwake-records/writes.ts) write exactly what the
// engine wrote before — today's key, canonical bytes and content type — through putImmutable
// (create-only; an existing key must hold the same bytes), and return what they wrote.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { putCodeRelease, putContentRelease, putEntryObject, putRecordAt, putSiteRelease } from '@foliwake/versioned-repository/foliwake-records';
import { canonicalBytes, digestBytes } from '../../dist/shared/canonical.js';
import { StoreError } from '../../dist/store/errors.js';
import { createMemoryStore } from '../../dist/store/memory.js';

const CR = { schema: 'content-release/1', html_contract: 1, entries: { '/': { page_id: 'home', body: 'sha256:00', media: [], metadata: { title: 'Home' } } } };
const SR = { schema: 'site-release/1', site: 's', parent: null, content_release: `cr_${'1'.repeat(64)}`, code_release: `cd_${'2'.repeat(64)}`, html_contract: 1, created_at: 'T', operation: { id: 'op_x', kind: 'publish', pages: ['home'] } };
const CD = { schema: 'code-release/1', html_contract: 1, shell: 'shell.json', files: {} };

/** A memory store that records every put (key, content type, bytes). */
function recording() {
  const store = createMemoryStore();
  const puts = [];
  const putCreateOnly = store.putCreateOnly.bind(store);
  store.putCreateOnly = async (key, bytes, contentType) => {
    puts.push({ key, contentType, bytes: Buffer.from(bytes).toString('utf8') });
    return putCreateOnly(key, bytes, contentType);
  };
  return { store, puts };
}

test('each helper writes today\'s key, canonical bytes and content type, and returns them', async () => {
  const { store, puts } = recording();
  const crId = `cr_${'a'.repeat(64)}`;
  const srId = `sr_${'b'.repeat(32)}`;
  const cdId = `cd_${'c'.repeat(64)}`;
  const writes = [
    await putContentRelease(store, 'live', crId, CR),
    await putContentRelease(store, 'preview', crId, CR),
    await putSiteRelease(store, 'live', srId, SR),
    await putSiteRelease(store, 'preview', srId, SR),
    await putCodeRelease(store, cdId, CD),
    await putEntryObject(store, 'media/abc.jpg', Buffer.from('jpeg bytes'), 'image/jpeg'),
    await putRecordAt(store, 'branches/x--00000000/selections/sel_1.json', { b: 2, a: 1 }),
  ];
  assert.deepEqual(puts, [
    { key: `content-releases/${crId}.json`, contentType: 'application/json', bytes: canonicalBytes(CR).toString('utf8') },
    { key: `preview/content-releases/${crId}.json`, contentType: 'application/json', bytes: canonicalBytes(CR).toString('utf8') },
    { key: `site-releases/${srId}.json`, contentType: 'application/json', bytes: canonicalBytes(SR).toString('utf8') },
    { key: `preview/site-releases/${srId}.json`, contentType: 'application/json', bytes: canonicalBytes(SR).toString('utf8') },
    { key: `code-releases/${cdId}.json`, contentType: 'application/json', bytes: canonicalBytes(CD).toString('utf8') },
    { key: 'media/abc.jpg', contentType: 'image/jpeg', bytes: 'jpeg bytes' },
    { key: 'branches/x--00000000/selections/sel_1.json', contentType: 'application/json', bytes: '{"a":1,"b":2}' },
  ]);
  for (const [i, w] of writes.entries()) {
    assert.equal(w.key, puts[i].key);
    assert.equal(w.bytes.toString('utf8'), puts[i].bytes);
    assert.equal(w.digest, digestBytes(w.bytes));
    assert.equal(w.created, true);
  }
});

test('putImmutable semantics: the same bytes again are reused (created false), different bytes are an integrity error', async () => {
  const { store } = recording();
  const crId = `cr_${'d'.repeat(64)}`;
  assert.equal((await putContentRelease(store, 'live', crId, CR)).created, true);
  assert.equal((await putContentRelease(store, 'live', crId, CR)).created, false);
  await assert.rejects(putContentRelease(store, 'live', crId, { ...CR, html_contract: 2 }), (error) => error instanceof StoreError && error.kind === 'integrity');
});

