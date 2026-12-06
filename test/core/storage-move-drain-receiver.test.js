// The drain covers a delete the storage service received and applies late (src/operations/storage-move/drain.ts):
// site `a` moves to a bucket reached through a local S3 proxy in front of SeaweedFS; the move fails after its
// final pass and is cancelled. The proxy takes the cancel's first DELETE and applies it only after a delay
// shorter than the delete deadline, while recovery takes the cancel from its operation. A move onto that
// bucket is refused (busy), the replacement cancel waits out the drain, and a new move onto the bucket makes
// it live: the late DELETE landed before, so no file of the new copy is lost.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, test } from 'node:test';

import { drainBounds } from '../../dist/operations/storage-move/drain.js';
import { moveTestHooks } from '../../dist/operations/storage-move/run-types.js';
import { deleteBounds } from '../../dist/store/bucket-admin.js';
import { closeLocalStores } from '../../dist/store/index.js';
import { closeSiteStores } from '../../dist/sites/store/open.js';
import { deleteTestBucket } from '../store/helpers.js';
import { coreErrorOf } from './helpers.js';
import {
  KEY_ID_ENV,
  SECRET_ENV,
  finished,
  freshBucket,
  ok,
  s3Config,
  seaweed,
  servedPage,
  skipStore,
  snapshotOf,
  startMove,
  storeOf,
  twoLiveSites,
  withCore,
  withStateDb,
} from './storage-move-site.js';

const LATE_MS = 3000;

/**
 * An S3 proxy in front of SeaweedFS: every request is passed on as it came (its signature names the proxy's
 * host, which is passed on too), except one DELETE after `holdNextDelete()`: it is applied `LATE_MS` later.
 */
async function startProxy() {
  const upstream = new URL(seaweed.endpoint);
  const late = { hold: false, received: null, appliedAt: null };
  let receivedNow;
  const received = new Promise((resolve) => (receivedNow = resolve));
  const pass = (req, res) => {
    const options = { host: upstream.hostname, port: upstream.port, method: req.method, path: req.url };
    const forward = http.request({ ...options, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode, answer.headers);
      answer.pipe(res);
    });
    forward.on('error', () => res.destroy());
    req.pipe(forward);
  };
  const server = http.createServer((req, res) => {
    if (req.method !== 'DELETE' || !late.hold) return pass(req, res);
    late.hold = false;
    late.received = req.url;
    receivedNow();
    setTimeout(() => {
      late.appliedAt = Date.now();
      pass(req, res);
    }, LATE_MS);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const close = () => new Promise((resolve) => server.close(resolve));
  return { endpoint, late, received, holdNextDelete: () => (late.hold = true), close };
}

const made = [];
let fixture;
let proxy;

describe('the drain covers a delete applied late by the service', { skip: skipStore, timeout: 900_000 }, () => {
  before(async () => {
    fixture = await twoLiveSites(made);
    proxy = await startProxy();
    Object.assign(deleteBounds, { timeoutMs: 4000 });
    Object.assign(drainBounds, { marginMs: 2000 });
  });
  after(async () => {
    Object.assign(deleteBounds, { timeoutMs: 30_000 });
    Object.assign(drainBounds, { marginMs: 30_000 });
    moveTestHooks.atPhase = undefined;
    await proxy?.close();
    closeLocalStores();
    closeSiteStores();
    for (const bucket of made) await deleteTestBucket({ ...seaweed, bucket }).catch(() => {});
    await fixture?.project.cleanup();
  });

  const file = () => fixture.project.file;
  const core = (fn) => withCore(file(), fn);

  test('a DELETE received and applied late lands before any move onto the bucket', async () => {
    const bucket = await freshBucket(made);
    const target = {
      kind: 'other',
      endpoint: proxy.endpoint,
      region: 'us-east-1',
      bucket,
      keyIdEnv: KEY_ID_ENV,
      secretEnv: SECRET_ENV,
    };
    const source = await snapshotOf(await storeOf(file(), 'a'));
    moveTestHooks.atPhase = (phase) => {
      if (phase === 'final') throw new Error('injected after the final pass');
    };
    let failed;
    try {
      failed = await core(async (caller) => finished(caller, await startMove(caller, 'a', target)));
    } finally {
      moveTestHooks.atPhase = undefined;
    }
    assert.equal(failed.state, 'failed');
    const { move } = await core((caller) => caller.sites.storageMove({ site: 'a' }));

    proxy.holdNextDelete();
    const cancel = () => core(async (caller) => finished(caller, await caller.sites.cancelStorageMove(moveOf(move))));
    const first = cancel().catch((error) => error);
    await proxy.received;
    const { operations } = await core((caller) => caller.operations.list({ site: 'a' }));
    const slow = operations.find((one) => one.kind === 'site.cancel-storage-move' && one.state === 'running');
    await withStateDb(file(), 'a', (db) =>
      db.prepare('UPDATE core_operations SET lease_until = 0 WHERE id = ?').run(slow.id),
    );
    await core((caller) => caller.operations.recover({ site: 'a', waitMs: null }));

    const plan = await core((caller) => caller.sites.moveStoragePlan({ site: 'a', target }));
    const early = core((caller) => caller.sites.moveStorage({ site: 'a', target, confirm: 'a', expect: plan.expect }));
    assert.equal((await coreErrorOf(early)).coreError.code, 'STORAGE_MOVE_BUSY');

    ok(await cancel(), 'the replacement cancel');
    const movedAt = Date.now();
    ok(await core(async (caller) => finished(caller, await startMove(caller, 'a', target))), 'the new move');
    await first;
    assert.ok(proxy.late.appliedAt !== null && proxy.late.appliedAt < movedAt, 'the late DELETE landed first');

    const config = s3Config(bucket);
    const copy = await snapshotOf(config);
    for (const [key, sha] of Object.entries(source)) assert.equal(copy[key], sha, key);
    assert.equal((await servedPage(config, 'a')).status, 200);
  });
});

const moveOf = (move) => ({ site: 'a', move: move.id });
