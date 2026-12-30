// Which work a recovery takes: what the site's locks allow, never what a clock says; what may go live as it was
// confirmed, or nothing at all; and its own claims, kept while it works and given back when it stops.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import { toCoreFailure } from '../../dist/core/errors.js';
import { createOperatorCaller } from '../../dist/core/index.js';
import { recoverSite } from '../../dist/core/operations/recover.js';
import { openOperationTable } from '../../dist/core/operations/table.js';
import { openDatabase } from '../../dist/publish/db.js';
import { createPublisher } from '../../dist/publish/index.js';
import { StateLockedError } from '../../dist/shared/state-lock.js';
import { SiteBindingError } from '../../dist/sites/binding-records.js';
import { withStateLease } from '../../dist/sources/snapshots.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { recoverUnderLock } from './publisher-recovery.js';

const HOUR = 60 * 60_000;
const site = { id: 'acme', org: 'acme-org', privateValues: { words: [] } };
const nothing = { operations: [], invalidations: { processed: 0, pending: 0 } };

let dir;
let settings;
let calls;
let publisherRecovers;
let cacheAnswers;
let branchesRecover;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'recover-claims-'));
});
after(() => rm(dir, { recursive: true, force: true }));
beforeEach(() => {
  const dbPath = path.join(dir, `${Math.random().toString(16).slice(2)}.sqlite`);
  settings = { id: 'acme', dbPath, stateDir: dir, lockWaitMs: 50 };
  calls = [];
  publisherRecovers = async () => nothing;
  cacheAnswers = async () => {};
  branchesRecover = async () => [];
});

const runtime = (over = {}) => ({
  logDetail: () => {},
  sites: async () => [site],
  siteSettings: async () => settings,
  openPublisher: async () => ({
    recover: (options) =>
      recoverUnderLock(settings, options, () => {
        calls.push(options.liveWrites);
        return publisherRecovers();
      }),
    runInvalidations: async () => {
      await cacheAnswers();
      return { processed: 0, pending: 0 };
    },
    status: async () => ({ live: null, pendingInvalidations: 0 }),
    close: () => {},
  }),
  openBranches: async () => ({ recover: branchesRecover, close: () => {} }),
  ...over,
});

/** The real publisher of a site without a release. `before`: what happens once it is open, before it recovers. */
const withPublisher = (before) =>
  runtime({
    openPublisher: async () => {
      const { dbPath, lockWaitMs } = settings;
      const options = { store: createMemoryStore(), dbPath, cwd: dir, purger: null, lockWaitMs };
      const publisher = await createPublisher(options);
      await before();
      return publisher;
    },
  });
const recover = (options = {}) => recoverSite(runtime(), site, { waitMs: null, ...options });

/** What a client reads of the refusal. */
const refusalOf = (call) =>
  call.then(
    () => assert.fail('it was not refused'),
    (error) => toCoreFailure(error).coreError,
  );

async function withTable(use) {
  const table = await openOperationTable(settings.dbPath);
  try {
    return await use(table);
  } finally {
    table.close();
  }
}
const rowOf = (id) => withTable((table) => table.get('acme', id));

/** A row its worker claimed, with a lease until `leaseUntil`; the worker is a living process of another host. */
const claimed = (leaseUntil, kind = 'unpublish') =>
  withTable((table) => {
    const request = { kind, org: 'acme-org', site: 'acme', input: {}, principal: 'operator:cli' };
    const accepted = { ...request, idempotencyKey: null, requestHash: 'h', leaseUntil, now: new Date() };
    const { id } = table.accept(accepted).row.operation;
    const owner = { host: 'elsewhere', pid: 1, start: null };
    return { id, generation: table.claim(id, { state: 'queued', generation: 0 }, owner, leaseUntil) };
  });

function interrupted(id, over = {}) {
  const engine = openDatabase(settings.dbPath);
  const intent = { operation_id: id, kind: 'content_publish', channel: 'live', pages: ['help'], ...over };
  engine.insertIntent(intent, 'commit_unknown', new Date().toISOString());
  engine.close();
}

for (const [name, lease, now] of [
  ['a paused worker whose lease ran out', () => Date.now() - 1, () => new Date()],
  ['another clock, an hour ahead', () => Date.now() + 30_000, () => new Date(Date.now() + HOUR)],
]) {
  test(`${name}: while it holds the site's lock it is left alone, and nothing is touched`, async () => {
    const worker = await claimed(lease());
    const before = await rowOf(worker.id);
    await withStateLease(settings, 'unpublish', now, async () => {
      assert.equal((await refusalOf(recover({ now }))).code, 'STATE_LOCKED');
      assert.deepEqual(await rowOf(worker.id), before, 'the row is as the worker left it');
      assert.deepEqual(calls, [], 'the engine was not asked');
      // The worker goes on: its claim is still its own.
      await withTable((table) => assert.equal(table.renew(worker.id, worker.generation, Date.now() + HOUR), true));
    });
    await withTable((table) =>
      assert.equal(table.finish(worker.id, worker.generation, { state: 'succeeded' }, new Date()), true),
    );
  });
}

test('`abandoned` is a hint of the reader’s clock: the row shows it, the lock decides', async () => {
  const worker = await claimed(Date.now() - 1);
  const caller = createOperatorCaller(runtime());
  assert.equal((await caller.operations.get({ site: 'acme', id: worker.id })).abandoned, true);
  await withStateLease(
    settings,
    'unpublish',
    () => new Date(),
    async () => {
      const refused = await refusalOf(caller.operations.recover({ site: 'acme', waitMs: null, liveWrites: [] }));
      assert.equal(refused.category, 'busy');
    },
  );
});

test('a recovery longer than its own claim keeps it: a second one takes nothing, the first one settles', async () => {
  const worker = await claimed(Date.now() - 1);
  let end;
  // The long part is the wait for the cache, which holds no lock.
  cacheAnswers = () => new Promise((resolve) => (end = resolve));
  const first = recover({ leaseMs: 90, waitMs: 1000 });
  while (!end) await new Promise((resolve) => setTimeout(resolve, 5));
  const taken = await rowOf(worker.id);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual((await recover({ leaseMs: 90 })).operations, [], 'the second one leaves it');
  assert.equal((await rowOf(worker.id)).claimGeneration, taken.claimGeneration);
  end();
  assert.deepEqual(
    (await first).operations.map((operation) => operation.id),
    [worker.id],
  );
});

test('a recovery that fails gives its claims back: the row is as it was, and may be taken at once', async () => {
  const worker = await claimed(Date.now() - 1);
  publisherRecovers = async () => {
    throw new Error('the storage is gone');
  };
  await assert.rejects(recover());
  const row = await rowOf(worker.id);
  assert.deepEqual([row.operation.state, row.leaseUntil], ['running', 0]);
  publisherRecovers = async () => nothing;
  assert.equal((await recover()).operations[0].id, worker.id);
});

test('a write of live that was not confirmed refuses it all, before any claim', async () => {
  const worker = await claimed(Date.now() - 1);
  interrupted('op_shown');
  interrupted('op_preview', { kind: 'preview', channel: 'preview' });
  assert.equal((await recover({ liveWrites: ['op_shown'] })).operations.length, 1, 'a preview needs no yes');
  assert.deepEqual(calls.at(-1), ['op_shown'], 'the publisher checks the list under its lock');

  const next = await claimed(Date.now() - 1);
  interrupted('op_meanwhile');
  const before = await rowOf(next.id);
  calls.length = 0;
  for (const liveWrites of [[], ['op_shown']]) {
    const refused = await refusalOf(recover({ liveWrites }));
    assert.deepEqual([refused.code, refused.category], ['RECOVERY_NOT_CONFIRMED', 'conflict']);
  }
  assert.deepEqual([await rowOf(next.id), calls], [before, []], 'nothing was touched');
  assert.equal((await recover()).operations.length, 1, 'without a list everything is resolved, as before');
  assert.notEqual(worker.id, next.id);
});

test('a write of live that stops once the publisher is open: refused, and the worker keeps its claim', async () => {
  const worker = await claimed(Date.now() - 1);
  const before = await rowOf(worker.id);
  const opened = withPublisher(async () => interrupted('op_meanwhile'));
  const refused = await refusalOf(recoverSite(opened, site, { waitMs: null, liveWrites: [] }));
  assert.equal(refused.code, 'RECOVERY_NOT_CONFIRMED');
  assert.deepEqual(await rowOf(worker.id), before, 'its generation and its lease are as they were');
  await withTable((table) => assert.equal(table.renew(worker.id, worker.generation, Date.now() + HOUR), true));
});

test('another operation takes the site once the publisher is open: busy, and the worker keeps its claim', async () => {
  const worker = await claimed(Date.now() - 1);
  const before = await rowOf(worker.id);
  let release;
  let holding;
  const takeSite = () =>
    new Promise((resolve) => {
      const hold = () => new Promise((end) => resolve((release = end)));
      holding = withStateLease(settings, 'publish', () => new Date(), hold);
    });
  const refused = await refusalOf(recoverSite(withPublisher(takeSite), site, { waitMs: null, liveWrites: [] }));
  assert.equal(refused.code, 'STATE_LOCKED');
  assert.deepEqual(await rowOf(worker.id), before);
  release();
  await holding;
  const answer = await recoverSite(
    withPublisher(async () => {}),
    site,
    { waitMs: null, liveWrites: [] },
  );
  assert.equal(answer.operations[0].id, worker.id, 'with the site free the same call settles it');
});

test('a site that has no engine state yet: the same check and claims, under a lock of their own', async () => {
  const creation = await claimed(Date.now() - 1, 'create');
  const openPublisher = async () => {
    throw new SiteBindingError('SITE_NOT_ADOPTED', 'no binding yet');
  };
  const unbound = (liveWrites) => recoverSite(runtime({ openPublisher }), site, { waitMs: null, liveWrites });
  const before = await rowOf(creation.id);
  await withStateLease(
    settings,
    'create',
    () => new Date(),
    async () => {
      assert.equal((await refusalOf(unbound([]))).code, 'STATE_LOCKED');
    },
  );
  interrupted('op_1');
  assert.equal((await refusalOf(unbound([]))).code, 'RECOVERY_NOT_CONFIRMED');
  assert.deepEqual(await rowOf(creation.id), before);
  assert.equal((await unbound(['op_1'])).operations[0].id, creation.id);
});

test('an interrupted write that names no channel goes to live: it is asked for too', async () => {
  interrupted('op_old', { channel: null });
  assert.equal((await refusalOf(recover({ liveWrites: [] }))).code, 'RECOVERY_NOT_CONFIRMED');
  await recover({ liveWrites: ['op_old'] });
});

test('the site is taken after the publisher’s part: the answer says that part of it is done', async () => {
  await claimed(Date.now() - 1);
  const holder = { owner: 'x', pid: 1, host: 'elsewhere', command: 'branch update', acquired_at: 'now' };
  branchesRecover = async () => {
    throw new StateLockedError(holder, 60_000);
  };
  const refused = await refusalOf(recover());
  assert.deepEqual([refused.code, refused.category], ['RECOVERY_INCOMPLETE', 'busy']);
  assert.doesNotMatch(refused.message, /nothing was changed/i);
});
