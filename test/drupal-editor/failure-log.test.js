// A worker command that fails logs inside the command's context (src/observability/integration.ts):
// the line carries the command and connection, and the site's private values are scrubbed from it.
// The failure is the S3 store's "Bucket … does not exist at …" (packages/versioned-repository
// store/s3.ts, reached through createSiteContext → ensureBucket), naming the site's real bucket
// and endpoint; it is thrown from the sync hook so that no bucket has to be removed.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { configureLogging } from '../../dist/observability/logging.js';
import { A, createHarness, skipReason as skip } from './harness.js';

describe('integration worker failure log', { skip }, () => {
  let h;
  const lines = [];
  before(async () => {
    h = await createHarness({ productionLog: true });
    configureLogging({ format: 'json', write: (line) => lines.push(line) });
  });
  after(async () => {
    configureLogging();
    await h?.close();
  });

  test('a failed command logs with its command and connection, without the bucket or endpoint', async () => {
    const { bucket, endpoint } = h.site.store;
    h.beforeSync = async () => {
      throw Object.assign(new Error(`Bucket ${bucket} does not exist at ${endpoint}. \`init\` creates it; otherwise check the bucket name for a typo. Nothing was created.`), { code: 'missing_bucket' });
    };
    const upd = await h.update([A]);
    assert.equal(upd.state, 'failed', JSON.stringify(upd));
    const records = lines.map((line) => JSON.parse(line)).filter((r) => r.logger === 'foliwake.integration' && r.message.includes('failed: missing_bucket'));
    assert.equal(records.length, 1, lines.join(''));
    const [record] = records;
    assert.equal(record.properties.connection, 'ultra');
    assert.match(record.properties.command, /^[A-Za-z0-9]/);
    assert.ok(!record.message.includes(bucket) && !record.message.includes(endpoint), record.message);
    assert.match(record.message, /Bucket <hidden> does not exist at <hidden>/);
  });
});
