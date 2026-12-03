// Regression of readonly-no-bucket-create.test.js: read-only commands refuse a missing bucket
// (good), but the refusal is a StoreError of kind 'unavailable', which
// describeError() renders as "Cannot reach the store (… does not exist …). Is
// it running? Start it with `pnpm store:up`." — telling the operator the
// store is down when it answered 404 for a mistyped bucket name.
//
// Needs the local SeaweedFS (read-only: HEAD of a bucket that is never created).
// Expected: the message names the missing bucket without the "Cannot reach /
// Is it running" advice. Observed: both are printed.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';

import { describeError } from '../../dist/cli/describe-error.js';
import { createS3Store, ensureBucket } from '../../dist/store/index.js';
import { ENDPOINT, storeReachable } from './helpers.js';

const reachable = await storeReachable();

test('a missing bucket is not reported as an unreachable store', {
  skip: reachable ? false : 'local SeaweedFS not reachable',
}, async () => {
  const bucket = `foliwake-test-rereview-missing-${randomBytes(4).toString('hex')}`; // never created
  const store = createS3Store({ endpoint: ENDPOINT, bucket, region: 'us-east-1', accessKeyId: 'foliwake-local-access', secretAccessKey: 'foliwake-local-secret-not-for-production' });
  const error = await ensureBucket(store, { create: false }).then(() => null, (e) => e);
  assert.ok(error, 'sanity: refused');
  const text = describeError(error);
  assert.match(text, new RegExp(`${bucket} does not exist`));
  assert.doesNotMatch(text, /Cannot reach the store|Is it running/, text);
});
