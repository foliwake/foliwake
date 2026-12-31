import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { redirectKey } from '@foliwake/release-formats/redirect-object';
import { isMutableKey } from '@foliwake/versioned-repository/foliwake-records';
import { createMemoryStore } from '@foliwake/versioned-repository/store';
import { storageGraphSchema } from '../../dist/core/sites/storage-graph-schema.js';
import { StorageInspector } from '../../dist/inspect/storage-graph.js';
import { placeOf } from '../../dist/operations/storage-move/bounded-read.js';
import { isMovedKey, OBJECT_LIMIT } from '../../dist/operations/storage-move/records.js';
import { transferObject } from '../../dist/operations/storage-move/transfer.js';
import { buildRedirectObject, readReleaseRedirects, storeRedirects } from '../../dist/redirects/object.js';
import { backupDataDir, restoreDataDir } from '../../dist/server/data-backup.js';
import { closeLocalStores, ensureBucket, openStore } from '../../dist/store/index.js';
import { makeSite, objectOf, page, requestOf, SR } from '../inspect/graph-site.js';

async function folder(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'redirect-parts-'));
  t.after(async () => {
    closeLocalStores();
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function build(status) {
  const rules = ['/*', '/a', '/b'].map((source, i) => ({
    source,
    destination: '/new',
    status: i === 1 ? status : 301,
    at: { source: 'content', path: 'moves.csv', tab: null, row: i + 2 },
  }));
  return buildRedirectObject({ accepted: true, rules, suppressed: new Set(), errors: [] });
}

test('a table-only change draws and retains the shared part and compares the other part and root', async (t) => {
  const store = createMemoryStore();
  const pages = { '/new': page('new', { bodyOf: 1 }) };
  const { site } = await makeSite(store, await folder(t), { releases: [pages, pages] });
  const before = build(301);
  const after = build(302);
  for (const [i, table] of [before, after].entries()) {
    const key = 'site-releases/' + SR(i + 1) + '.json';
    const { body, token } = await store.get(key);
    const release = { ...JSON.parse(body), ...(await storeRedirects(store, '', table)) };
    await store.putIfMatch(key, Buffer.from(JSON.stringify(release)), token);
  }
  const inspector = new StorageInspector({ storeOf: () => store });
  const answer = await inspector.graph(requestOf(site, ['new'], { diff: true }));
  storageGraphSchema.parse(answer);
  assert.equal(answer.diff.state, 'complete');
  assert.equal(answer.diff.nodes.added.length, 2);
  assert.equal(answer.diff.nodes.removed.length, 2);
  const root = objectOf(answer, redirectKey(after.manifest.digest));
  assert.equal(root.presence, 'present');
  for (const { ref } of after.parts) {
    const part = objectOf(answer, redirectKey(ref.digest));
    assert.equal(part.size, ref.bytes);
    assert.ok(answer.edges.some(({ from, to }) => from === root.id && to === part.id));
    const shared = before.parts.some((old) => old.ref.digest === ref.digest);
    assert.deepEqual(part.referencedBy.counts, shared ? { live: 1, history: 1 } : { live: 1 });
  }
  assert.doesNotMatch(JSON.stringify(answer), /moves\.csv/);
});

test('local storage transfer and backup restore preserve private roots and parts on both channels', async (t) => {
  const dir = await folder(t);
  const location = (name) => ({ endpoint: pathToFileURL(path.join(dir, name)).href, bucket: 'objects' });
  for (const name of ['source', 'data']) await ensureBucket(openStore(location(name)));
  const from = placeOf(location('source'));
  const to = placeOf(location('data'));
  const table = build(308);
  for (const prefix of ['', 'preview/']) await storeRedirects(from.store, prefix, table);
  let copied = 0;
  for await (const items of from.admin.list()) {
    for (const item of items) {
      assert.ok(isMovedKey(item.key));
      assert.equal(isMutableKey(item.key), false);
      const result = await transferObject(from, to, { ...item, mutable: false }, { limit: OBJECT_LIMIT });
      assert.ok(result.wrote);
      copied++;
    }
  }
  assert.equal(copied, 6);
  const archive = path.join(dir, 'data.tar.gz');
  await backupDataDir(path.join(dir, 'data'), archive);
  closeLocalStores();
  await rename(path.join(dir, 'data'), path.join(dir, 'saved'));
  await restoreDataDir(path.join(dir, 'data'), archive);
  const restored = placeOf(location('data'));
  for (const prefix of ['', 'preview/']) {
    const checked = await readReleaseRedirects(restored.store, prefix, { redirects: table.manifest });
    assert.equal(checked.rules.get('/a').status, 308);
    assert.equal(checked.rules.size, 3);
  }
});
