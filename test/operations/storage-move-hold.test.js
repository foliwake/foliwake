// The publishing hold of a storage move (src/operations/storage-move/publishing-hold.ts) and core's gate
// over it (src/core/sites/storage/publishing-gate.ts), on a real state database: a move holds publishing
// only while its operation runs and its lease holds; paused publishing refuses writes, not a sync; a switch
// makes both wait and refuses once the wait is over.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { passPublishingGateAt } from '../../dist/core/sites/storage/publishing-gate.js';
import { openOperationTable } from '../../dist/core/operations/table.js';
import { claimRun, setPausePublishing, setRunState } from '../../dist/operations/storage-move/move-runs.js';
import { openMoveStore } from '../../dist/operations/storage-move/move-store.js';
import { publishingHold } from '../../dist/operations/storage-move/publishing-hold.js';

const dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-move-hold-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const place = { kind: 'local', endpoint: 'file:///data/storage', bucket: 'site-a', region: '' };
let n = 0;

/** A state database with one move of site `a` and its running operation (lease `leaseMs` from now). */
async function moveWithOperation({ paused = false, leaseMs = 60_000 } = {}) {
  n += 1;
  const dbPath = path.join(dir, `state-${n}`, 'publisher.sqlite');
  const table = await openOperationTable(dbPath);
  const request = { kind: 'site.move-storage', org: 'default', site: 'a', input: {}, principal: 'operator:cli' };
  const { row } = table.accept({
    ...request,
    idempotencyKey: null,
    requestHash: 'h',
    leaseUntil: Date.now() + leaseMs,
    now: new Date(),
  });
  table.claim(
    row.operation.id,
    { state: 'queued', generation: row.claimGeneration },
    { host: os.hostname(), pid: process.pid, start: null },
    Date.now() + leaseMs,
  );
  const store = openMoveStore(dbPath);
  const id = `sm_${String(n).padStart(32, '0')}`;
  const move = {
    id,
    site: 'a',
    from: place,
    to: { ...place, bucket: 'site-b' },
    fromTarget: 'f',
    toTarget: 't',
    ontoPrevious: false,
    requestedBy: 'x',
  };
  await store.ledger.createMove(move);
  setPausePublishing(store.db, id, paused);
  claimRun(store.db, id, { operation: row.operation.id, attempt: 0, state: 'copying', step: 'copy' });
  return { dbPath, id, operation: row.operation.id, store, table };
}

test('no move, or a move without pause in its copy: no hold', async () => {
  const { dbPath, store, table } = await moveWithOperation();
  assert.equal(await publishingHold(dbPath, 'a'), null);
  assert.equal(await publishingHold(path.join(dir, 'none', 'publisher.sqlite'), 'a'), null);
  store.close();
  table.close();
});

test('paused publishing: writes are refused, a sync goes on; once the operation ends, writes go on', async () => {
  const { dbPath, operation, store, table } = await moveWithOperation({ paused: true });
  assert.deepEqual(await publishingHold(dbPath, 'a'), {
    move: (await publishingHold(dbPath, 'a')).move,
    paused: true,
    switching: false,
  });
  await assert.rejects(
    passPublishingGateAt(dbPath, 'a', 0),
    (error) => error.coreError.code === 'STORAGE_MOVE_IN_PROGRESS',
  );
  await passPublishingGateAt(dbPath, 'a', 0, false);
  table.finish(operation, 1, { state: 'cancelled' }, new Date());
  assert.equal(await publishingHold(dbPath, 'a'), null, 'a stopped run holds nothing');
  await passPublishingGateAt(dbPath, 'a', 0);
  store.close();
  table.close();
});

test('a run whose lease ran out (its process died) holds nothing, before any recovery', async () => {
  const { dbPath, store, table } = await moveWithOperation({ paused: true, leaseMs: -1 });
  assert.equal(await publishingHold(dbPath, 'a'), null);
  store.close();
  table.close();
});

test('the switch: writes and syncs wait for it, and are refused when the wait is over', async () => {
  const { dbPath, id, operation, store, table } = await moveWithOperation();
  setRunState(store.db, id, operation, 'switching', 'switch');
  assert.equal((await publishingHold(dbPath, 'a')).switching, true);
  const started = Date.now();
  await assert.rejects(
    passPublishingGateAt(dbPath, 'a', 300, false),
    (error) => error.coreError.code === 'STORAGE_MOVE_IN_PROGRESS',
  );
  assert.ok(Date.now() - started >= 300, 'it waited');
  const waiting = passPublishingGateAt(dbPath, 'a', 5_000);
  setTimeout(() => setRunState(store.db, id, operation, 'finishing', 'switch'), 300);
  await waiting;
  store.close();
  table.close();
});
