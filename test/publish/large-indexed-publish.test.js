// An indexed file over 64 MiB, at its real size, from the store to a visitor: a pointer to it is refused by a preview
// and by a publish until the whole check left a receipt; then it publishes, a lookup in its last block reads a few
// ranges, a second version replaces it, and a rollback brings the first one back although its receipt is gone, with no
// upload and no check: a release that was admitted needs none.
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { startOrigin, storeAssetStreams } from '@foliwake/origin/server';
import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { fileKindById } from '../../dist/files/kinds.js';
import { declaredBlobOf } from '../../dist/files/pointed.js';
import { pointerBytes } from '../../dist/files/pointer.js';
import { LargeChecks } from '../../dist/files/upload/large-checks.js';
import { receiptKey } from '../../dist/files/upload/receipts.js';
import { resolveDataSettings } from '../../dist/sites/file-settings.js';
import { FWIX_TYPE, indexedFileOfSize } from '../files/indexed-helpers.js';
import { keyOf, pointerOf } from '../files/large-helpers.js';
import { lastRecordOf, lookedUp } from '../files/large-lookup.js';
import { cleanupAll, live, setup } from './helpers.js';

after(cleanupAll);

const MiB = 1024 * 1024;
const PAGE = '---\nid: games\npath: /games\ntitle: Games\n---\n\n# Games\n\n[All games](./data/games.fwix)\n';
const DATA = resolveDataSettings({ files: { allow: ['indexed'] } });
const kind = fileKindById('indexed');
const codes = (result) => (result.diagnostics ?? []).map((diagnostic) => diagnostic.code);

/** A memory store whose receipts can be lost. */
function storeWithoutReceipts() {
  const store = createMemoryStore();
  const lost = new Set();
  const isLost = (key) => lost.has(key);
  return {
    ...store,
    lost,
    get: async (key) => (isLost(key) ? { status: 'missing' } : store.get(key)),
    head: async (key) => (isLost(key) ? { status: 'missing' } : store.head(key)),
  };
}

async function checked(store, bytes) {
  const checks = new LargeChecks();
  const file = declaredBlobOf(pointerOf(bytes), kind, kind.formats[0]);
  try {
    assert.equal(checks.start({ store, storage: 'a' }, file, 'unknown'), 'verifying');
    while (checks.known({ store, storage: 'a' }, file)?.status === 'verifying') {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(checks.known({ store, storage: 'a' }, file), null, 'accepted');
  } finally {
    await checks.close();
  }
}

test('from the store to a visitor, a second version and a rollback', { timeout: 300_000 }, async () => {
  const store = storeWithoutReceipts();
  const { ws, publisher } = await setup({ store, data: DATA });
  let server;
  try {
    const [first, second] = [indexedFileOfSize(64 * MiB + 1), indexedFileOfSize(65 * MiB)];
    for (const bytes of [first, second]) await store.putCreateOnly(keyOf(bytes), bytes, FWIX_TYPE);
    await mkdir(path.join(ws, 'content', 'data'), { recursive: true });
    await writeFile(path.join(ws, 'content', 'games.md'), PAGE);
    const point = (bytes) =>
      writeFile(path.join(ws, 'content', 'data', 'games.fwix.ptr'), pointerBytes(pointerOf(bytes)));
    const publish = () => publisher.publish({ pages: ['games'], requestedBy: 'test' });

    await point(first);
    const preview = await publisher.preview({ pages: ['games'] });
    assert.ok(codes(preview).includes('FILE_NOT_VERIFIED'), JSON.stringify(preview).slice(0, 500));
    const refused = await publish();
    assert.equal(refused.state, 'failed');
    assert.ok(codes(refused).includes('FILE_NOT_VERIFIED'), JSON.stringify(refused).slice(0, 500));

    await checked(store, first);
    assert.equal((await publisher.preview({ pages: ['games'] })).state, 'done');
    assert.equal((await publish()).state, 'committed');
    const release = (await live(store)).ref.site_release;

    server = await startOrigin({
      store,
      site: 'test',
      channel: 'live',
      port: 0,
      assetStreams: storeAssetStreams(store),
      log() {},
    });
    const local = path.join(ws, 'first.fwix');
    await writeFile(local, first);
    const expected = await lastRecordOf(local, first.length);
    const lookup = () => lookedUp(`http://127.0.0.1:${server.address().port}/${keyOf(first)}`, first.length, expected);
    assert.ok((await lookup()).requests <= 3);

    await point(second);
    assert.ok(codes(await publish()).includes('FILE_NOT_VERIFIED'), 'the second version needs its own receipt');
    await checked(store, second);
    assert.equal((await publish()).state, 'committed');
    assert.ok((await live(store)).cr.entries['/games'].media.includes(keyOf(second)));

    store.lost.add(receiptKey(pointerOf(first).sha256));
    const from = store.log.length;
    const back = await publisher.rollback({ to: release, requestedBy: 'test' });
    assert.equal(back.state, 'committed', JSON.stringify(back).slice(0, 500));
    assert.ok((await live(store)).cr.entries['/games'].media.includes(keyOf(first)));
    const touched = store.log.slice(from).filter(([op, key]) => key === keyOf(first) && op !== 'head');
    assert.deepEqual(touched, [], 'the file was neither uploaded nor read');
    await lookup();
  } finally {
    await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
    publisher.close();
    await rm(path.join(ws, 'first.fwix'), { force: true });
  }
});
