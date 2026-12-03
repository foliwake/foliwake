// Regression: read-only commands create missing buckets.
// `status --config … --site <id>` opens a site context, and createSiteContext
// (src/sites/context.js) calls ensureBucket() unless `ensure: false`. A typo in "storage.bucket" therefore silently creates
// a new, empty bucket on the first `status`, while `site list` deliberately
// reports "none (bucket not created yet)". A config typo is no permission to
// initialize or reset a site.
//
// Needs the local SeaweedFS; uses and deletes its own foliwake-test-review-* bucket.
//
// Expected: the bucket still does not exist after `status`. Observed: created.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { makeProject } from '../publish/sites-helpers.js';
import { bucketExists, cli, dropBucket, reviewBucket, storeReachable } from './helpers.js';

const reachable = await storeReachable();

test('read-only commands and adopt do not create a missing bucket; only init does', {
  skip: reachable ? false : 'local SeaweedFS not reachable (pnpm store:up)',
}, async () => {
  const bucket = reviewBucket('readonly');
  const project = await makeProject({ ids: ['a'], buckets: { a: bucket } });
  try {
    assert.equal(await bucketExists(bucket), false, 'sanity: the bucket does not exist yet');
    const list = await cli(['site', 'list', '--config', project.file]);
    assert.match(list.stdout, /bucket not created yet/, 'sanity: site list reports the missing bucket without creating it');
    assert.equal(await bucketExists(bucket), false);

    const status = await cli(['site', 'status', '--config', project.file, '--site', 'a']);
    assert.equal(await bucketExists(bucket), false, `status (exit ${status.code}) created bucket ${bucket}`);
    assert.notEqual(status.code, 0);
    assert.match(status.stderr, /STORE_MISSING/);

    // Every other non-init command reports instead of creating.
    for (const args of [
      ['page', 'changes', '--config', project.file, '--site', 'a'],
      ['site', 'adopt', '--config', project.file, '--site', 'a'],
      ['branch', 'list', '--config', project.file, '--site', 'a'],
      ['publish', 'help', '--config', project.file, '--site', 'a'],
      ['operation', 'recover', '--config', project.file, '--site', 'a'],
    ]) {
      const result = await cli(args);
      assert.notEqual(result.code, 0, `${args.join(' ')} succeeded on a missing bucket`);
      assert.match(result.stdout + result.stderr, /does not exist/, args.join(' '));
      assert.equal(await bucketExists(bucket), false, `${args.join(' ')} created bucket ${bucket}`);
    }

    // Only init creates it.
    const init = await cli(['code', 'prepare', '--config', project.file, '--site', 'a'], { env: { FOLIWAKE_SETTLE_DELAY_MS: '20' } });
    assert.equal(init.code, 0, init.stdout + init.stderr);
    assert.equal(await bucketExists(bucket), true);
  } finally {
    await dropBucket(bucket);
    await project.cleanup();
  }
});
