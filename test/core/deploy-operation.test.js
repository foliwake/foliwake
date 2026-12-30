// `code.deploy` as its own row (src/core/code/deploy-operation.ts): the lease is renewed on a timer
// whatever the deploy does, and a deploy whose row recovery took anyway is fenced: its next check
// throws DEPLOY_CLAIM_LOST and the row keeps what recovery wrote.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { asDeployOperation } from '../../dist/core/code/deploy-operation.js';
import { openOperationTable } from '../../dist/core/operations/table.js';

const dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-deploy-operation-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const site = { id: 'acme', org: 'acme-org', privateValues: { words: [] } };
const grant = { principal: 'operator:cli', installation: true, memberships: [] };
const input = { site: 'acme', rev: 'a'.repeat(40), sequence: 1 };
const steps = ['codePrepare', 'liveCheck', 'rebuild', 'review', 'release'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const answer = (operation) => ({ result: 'released', mode: 'auto', revision: input.rev, codeRelease: null, previewRelease: null, expect: null, siteRelease: null, previousSiteRelease: null, code: null, reason: null, gates: [], rebuild: null, release: null, at: new Date().toISOString(), operation });

test('the lease is renewed while the deploy waits, without any progress', async () => {
  const dbPath = path.join(dir, 'lease.sqlite');
  const table = await openOperationTable(dbPath);
  const leases = [];
  const done = await asDeployOperation(dbPath, site, grant, input, async (operation, fence) => {
    // Longer than one lease; the lease is long enough for a computer that stops for a moment.
    for (let i = 0; i < 6; i++) {
      await sleep(400);
      leases.push(table.get('acme', operation).leaseUntil - Date.now());
    }
    fence();
    return answer(operation);
  }, { steps, leaseMs: 1_500 });
  assert.ok(leases.every((left) => left > 0), `the lease never ran out: ${leases.join(', ')}`);
  assert.equal(table.get('acme', done.operation).operation.state, 'succeeded');
  table.close();
});

test('a deploy whose row recovery took while it waited stops at its next check and keeps nothing of it', async () => {
  const dbPath = path.join(dir, 'fence.sqlite');
  const table = await openOperationTable(dbPath);
  let released = false;
  const run = asDeployOperation(dbPath, site, grant, input, async (operation, fence) => {
    await sleep(50);
    // Recovery judged the row abandoned meanwhile and settled it (as recover.ts does).
    const row = table.get('acme', operation);
    const generation = table.takeOver(row, { ownerGone: true, nowMs: Date.now() }, { host: 'recovery', pid: 1, start: null }, Date.now() + 1000);
    table.finish(operation, generation, { state: 'failed', error: { code: 'DEPLOY_INTERRUPTED', category: 'internal', retryable: true, message: 'stopped' } }, new Date());
    fence(); // as before the release
    released = true;
    return answer(operation);
  }, { steps });
  const failure = await run.then(() => assert.fail('expected DEPLOY_CLAIM_LOST'), (error) => error);
  assert.equal(failure.coreError.code, 'DEPLOY_CLAIM_LOST');
  assert.equal(released, false, 'nothing after the check runs');
  const [row] = table.list('acme', 1);
  assert.deepEqual([row.operation.state, row.operation.error.code], ['failed', 'DEPLOY_INTERRUPTED'], 'the row keeps what recovery wrote');
  table.close();
});
