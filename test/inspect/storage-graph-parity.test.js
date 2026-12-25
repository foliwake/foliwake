// One site, three stores: the storage graph of the same records is the same in memory, in a local folder and in an S3
// bucket (the local SeaweedFS), but for what only time decides. Then the example document of the schema.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';

import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

import { storageGraphSchema } from '../../dist/core/sites/storage-graph-schema.js';
import { StorageInspector } from '../../dist/inspect/storage-graph.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { createTestBucket, s3Environment } from '../store/helpers.js';
import { copy, dataFile, makeSite, page, requestOf } from './graph-site.js';

const env = await s3Environment();
let root;
let s3;

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'storage-graph-parity-'));
  if (!env.skip) {
    assert.equal(env.unreachable, null);
    s3 = await createTestBucket(env);
  }
});
after(async () => {
  await s3?.cleanup();
  await rm(root, { recursive: true, force: true });
});

const files = { 'data/a.csv': dataFile(20, 'csv') };
const START = page('start', { bodyOf: 1, media: [copy(10), copy(11)] });
const CONTENT = {
  releases: [
    { '/start': page('start', { bodyOf: 5, media: [copy(10)] }) },
    { '/start': START, '/data': page('data', { bodyOf: 2, media: [copy(11), copy(20, 'csv')], files, uses: 30 }) },
  ],
  preview: { '/start': page('start', { bodyOf: 7, media: [copy(10)], markdown: 8 }) },
  missing: [copy(11)],
};

/** The answer without what only time, the clock or the order of answers decides. */
function comparable(answer) {
  const { observedAt: _at, budget, ...rest } = answer;
  const { timeMs: _ms, ...used } = budget.used;
  return { ...rest, budget: { ...budget, used } };
}

async function graphOf(name, store, options = {}) {
  const { site } = await makeSite(store, path.join(root, `state-${name}`), { ...CONTENT, store: options.config });
  const inspector = new StorageInspector(options.config ? {} : { storeOf: () => store });
  return comparable(
    storageGraphSchema.parse(await inspector.graph(requestOf(site, ['start', 'data'], { diff: true }))),
  );
}

async function inFolder() {
  const bucket = path.join(root, 'folder', 'bucket');
  await mkdir(bucket, { recursive: true, mode: 0o700 });
  const store = createFilesystemStore({ root: bucket });
  const config = { endpoint: pathToFileURL(path.join(root, 'folder')).href, bucket: 'bucket' };
  try {
    return await graphOf('folder', store, { config });
  } finally {
    store.close?.();
  }
}

test('memory and a local folder give the same graph', async () => {
  const memory = await graphOf('memory', createMemoryStore());
  assert.equal(memory.coverage.graph.problems, 1);
  assert.equal(memory.diff.state, 'complete');
  assert.deepEqual(await inFolder(), memory);
});

test('memory and S3 give the same graph', { skip: env.skip }, async () => {
  const memory = await graphOf('memory-2', createMemoryStore());
  assert.deepEqual(await graphOf('s3', s3.makeStore(), { config: { ...s3.config, bucket: s3.bucket } }), memory);
});

test('the example document passes the schema, and its counts reconcile', async () => {
  const file = new URL('../fixtures/inspect/graph-example.json', import.meta.url);
  const example = storageGraphSchema.parse(JSON.parse(await readFile(file, 'utf8')));
  const { presence, graph } = example.coverage;
  assert.equal(presence.checkable, presence.completed + presence.failed + presence.unchecked);
  assert.deepEqual([graph.nodes, graph.edges], [example.nodes.length, example.edges.length]);
});
