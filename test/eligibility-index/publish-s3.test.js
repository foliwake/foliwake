// The main property of the publisher's eligibility step on S3 (SeaweedFS, docker-compose.yml): random live and
// preview histories in a fresh test bucket, index(head) == walk(head) after every release. Unreachable store →
// FAIL; FOLIWAKE_SKIP_STORE=1 → skipped.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { createTestBucket, s3Environment } from '../store/helpers.js';
import { runHistory } from './random-history.js';
import { getJson } from './store-helpers.js';

const env = await s3Environment();

describe('eligibility step on S3 (SeaweedFS)', { skip: env.skip }, () => {
  let bucket;
  before(async () => {
    bucket = await createTestBucket(env);
  });
  after(async () => bucket?.cleanup());

  test('property, live, seed 41: index(head) == walk(head) after every release', async () => {
    await runHistory(41, 'live', 25, { store: bucket.makeStore() });
  });

  test('property, preview, seed 42: preview sets and migration code only', async () => {
    await runHistory(42, 'preview', 20, { store: bucket.makeStore() });
  });

  test('property, live, large batches on S3: layouts split', async () => {
    const store = bucket.makeStore();
    const { chain } = await runHistory(43, 'live', 30, { freshMax: 1500, store });
    const head = await getJson(store, `site-releases/${chain.head()}.json`);
    const root = await getJson(store, `eligibility/sha256/${head.eligibility.root.slice('sha256:'.length)}`);
    assert.ok(root.sets.media.bits > 0, `media set split: ${root.sets.media.count} members`);
  });
});
