// The catalog journal conformance suite on S3 (the local SeaweedFS of docker-compose.yml). Two independent clients
// stand for two processes. An unreachable store fails these tests; FOLIWAKE_SKIP_STORE=1 skips them.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { createPrefixedStore } from '../../dist/store/prefixed.js';
import { createTestBucket, s3Environment } from '../store/helpers.js';
import { defineJournalConformance } from './journal-conformance.js';
import { defineJournalEdges } from './journal-edges.js';

const env = await s3Environment();

describe('catalog journal on S3 (SeaweedFS)', { skip: env.skip }, () => {
  let bucket;
  let first;
  let second;
  let n = 0;
  before(async () => {
    bucket = await createTestBucket(env);
    first = bucket.makeStore({ timeoutMs: 30_000 });
    second = bucket.makeStore({ timeoutMs: 30_000 });
  });
  after(async () => bucket?.cleanup());

  const fresh = () => {
    const prefix = `journal-${++n}/`;
    return { store: createPrefixedStore(first, prefix), second: createPrefixedStore(second, prefix) };
  };
  defineJournalConformance(fresh, { timeout: 600_000 });
  defineJournalEdges(fresh, { timeout: 600_000 });
});

if (env.unreachable) {
  test('SeaweedFS S3 endpoint is reachable', () => assert.fail(env.unreachable));
}
