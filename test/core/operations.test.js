// The table of long operations, its executor and its recovery, on a real state
// database in a temporary folder; the engine is faked where a test needs it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, beforeEach, test } from 'node:test';

import { createCaller, createOperatorCaller } from '../../dist/core/index.js';
import { createExecutor } from '../../dist/core/operations/executor.js';
import { recoverSite } from '../../dist/core/operations/recover.js';
import { openOperationTable } from '../../dist/core/operations/table.js';
import { openDatabase } from '../../dist/publish/db.js';
import { beginAttempt, finishAttempt } from '../../dist/sources/attempts.js';
import { selectWithEvidence } from '../../dist/sources/selection-evidence.js';
import { withStateLease } from '../../dist/sources/snapshots.js';
import { coreErrorOf, memberOf, operator } from './helpers.js';
import { recoverUnderLock } from './publisher-recovery.js';

let dir;
let dbPath;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'core-operations-'));
});
after(() => rm(dir, { recursive: true, force: true }));
beforeEach(async () => {
  dbPath = path.join(dir, `${Math.random().toString(16).slice(2)}.sqlite`);
});

const site = { id: 'acme', org: 'acme-org', privateValues: { words: [] } };
const publisherCalls = [];
const fakePublisher = {
  recover: (options) => {
    publisherCalls.push('recover');
    return recoverUnderLock({ dbPath, lockWaitMs: 2000 }, options);
  },
  runInvalidations: async () => ({ processed: 0, pending: 0 }),
  status: async () => ({ live: null, pendingInvalidations: 0 }),
  close: () => {},
};
function runtime() {
  return {
    logDetail: () => {},
    sites: async () => [site],
    siteSettings: async () => ({ id: 'acme', dbPath, stateDir: dir, lockWaitMs: 2000 }),
    openPublisher: async () => fakePublisher,
    openBranches: async () => ({ recover: async () => [], close: () => {} }),
  };
}
const submission = (overrides = {}) => ({ runtime: runtime(), grant: operator, site, kind: 'unpublish', input: { site: 'acme', pages: ['home'] }, idempotencyKey: null, ...overrides });
const until = async (check) => {
  for (let i = 0; i < 200; i++) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('condition not reached');
};
const rowOf = async (id) => {
  const table = await openOperationTable(dbPath);
  try {
    return table.get('acme', id);
  } finally {
    table.close();
  }
};

test('an accepted operation runs to its outcome; the row keeps the result and the delivery', async () => {
  let delivered = false;
  const executor = createExecutor({
    handlers: {
      unpublish: async (work) => {
        work.stage('committing');
        return { outcome: { state: 'succeeded', result: { siteRelease: 'sr_1' }, delivery: { state: 'pending' } }, deliver: async () => ((delivered = true), { state: 'done' }) };
      },
    },
  });
  const accepted = await executor.submit(submission());
  assert.match(accepted.id, /^co_[0-9a-f]{32}$/);
  assert.equal(accepted.state, 'queued');
  await executor.close();
  const { operation } = await rowOf(accepted.id);
  assert.equal(operation.state, 'succeeded');
  assert.deepEqual(operation.result, { siteRelease: 'sr_1' });
  assert.equal(operation.stage, 'committing');
  assert.deepEqual(operation.delivery, { state: 'done' });
  assert.ok(delivered && operation.finishedAt);
});

test('the same retry key and request give the same operation; another request with that key is refused', async () => {
  const executor = createExecutor({ handlers: { unpublish: async () => ({ outcome: { state: 'succeeded' } }) } });
  const first = await executor.submit(submission({ idempotencyKey: 'key-0001' }));
  const again = await executor.submit(submission({ idempotencyKey: 'key-0001' }));
  assert.equal(again.id, first.id);
  const conflict = await coreErrorOf(executor.submit(submission({ idempotencyKey: 'key-0001', input: { site: 'acme', pages: ['other'] } })));
  assert.equal(conflict.coreError.code, 'IDEMPOTENCY_CONFLICT');
  await executor.close();
});

test('a failure before any engine record is failed; after one it is unknown, for recovery', async () => {
  const executor = createExecutor({
    handlers: {
      unpublish: async () => {
        throw new Error('before anything');
      },
      rollback: async (work) => {
        const engine = openDatabase(dbPath, (db, intent) => work.linkIntent(db, intent.operation_id));
        engine.insertIntent({ operation_id: 'op_x', kind: 'rollback_full', pages: [] }, 'requested', new Date().toISOString());
        engine.close();
        throw new Error('after the intent');
      },
    },
  });
  const failed = await executor.submit(submission());
  const unknown = await executor.submit(submission({ kind: 'rollback' }));
  await executor.close();
  assert.equal((await rowOf(failed.id)).operation.state, 'failed');
  assert.equal((await rowOf(failed.id)).operation.error.code, 'INTERNAL');
  assert.equal((await rowOf(unknown.id)).operation.state, 'unknown');
});

test('a worker that lost its claim writes nothing and starts no engine record', async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let linkError = null;
  const executor = createExecutor({
    handlers: {
      unpublish: async (work) => {
        await gate;
        const engine = openDatabase(dbPath, (db, intent) => work.linkIntent(db, intent.operation_id));
        try {
          engine.insertIntent({ operation_id: 'op_late', kind: 'unpublish', pages: [] }, 'requested', new Date().toISOString());
        } catch (error) {
          linkError = error;
        }
        const intent = engine.loadIntent('op_late');
        engine.close();
        assert.equal(intent, null, 'the intent insert was rolled back with its link');
        return { outcome: { state: 'succeeded', result: { late: true } } };
      },
    },
  });
  const accepted = await executor.submit(submission());
  const table = await openOperationTable(dbPath);
  const running = await until(() => (table.get('acme', accepted.id).operation.state === 'running' ? table.get('acme', accepted.id) : null));
  assert.equal(table.claim(accepted.id, { state: 'running', generation: running.claimGeneration }, { host: 'elsewhere', pid: 1, start: null }, Date.now() + 60_000), running.claimGeneration + 1);
  release();
  await executor.close();
  assert.match(String(linkError), /lost its claim/);
  const after = table.get('acme', accepted.id).operation;
  assert.equal(after.state, 'running');
  assert.equal(after.result, undefined);
  table.close();
});

test('cancel: a queued operation at once; a running one through its signal, while it says it can stop', async () => {
  const executor = createExecutor({
    handlers: {
      sync: async (work) => {
        work.cancellable(true);
        await new Promise((resolve) => work.signal.addEventListener('abort', resolve, { once: true }));
        return { outcome: { state: 'cancelled' } };
      },
    },
    leaseMs: 300,
    heartbeatMs: 20,
  });
  const caller = createOperatorCaller(runtime());
  const accepted = await executor.submit(submission({ kind: 'sync', input: { site: 'acme' } }));
  await until(async () => (await rowOf(accepted.id)).operation.cancellable);
  const requested = await caller.operations.cancel({ site: 'acme', id: accepted.id });
  assert.equal(requested.cancelRequested, true);
  const done = await caller.operations.wait({ site: 'acme', id: accepted.id, until: 'commit', timeoutMs: 5000 });
  assert.equal(done.state, 'cancelled');
  await executor.close();

  const table = await openOperationTable(dbPath);
  const { row } = table.accept({ kind: 'sync', org: 'acme-org', site: 'acme', input: {}, principal: 'operator:cli', idempotencyKey: null, requestHash: 'h', leaseUntil: Date.now() + 1000, now: new Date() });
  table.close();
  assert.equal((await caller.operations.cancel({ site: 'acme', id: row.operation.id })).state, 'cancelled');
});

test('operations.get and list answer the rows; wait returns the row as it is at its time limit', async () => {
  const table = await openOperationTable(dbPath);
  const { row } = table.accept({ kind: 'rollback', org: 'acme-org', site: 'acme', input: {}, principal: 'operator:cli', idempotencyKey: null, requestHash: 'h', leaseUntil: Date.now() + 60_000, now: new Date() });
  table.close();
  const caller = createOperatorCaller(runtime());
  assert.equal((await caller.operations.get({ site: 'acme', id: row.operation.id })).kind, 'rollback');
  assert.deepEqual((await caller.operations.list({ site: 'acme' })).operations.map((operation) => operation.id), [row.operation.id]);
  assert.equal((await caller.operations.wait({ site: 'acme', id: row.operation.id, until: 'commit', timeoutMs: 50 })).state, 'queued');
  const missing = await coreErrorOf(caller.operations.get({ site: 'acme', id: `co_${'0'.repeat(32)}` }));
  assert.equal(missing.coreError.code, 'OPERATION_UNKNOWN');
});

for (const [name, call] of Object.entries({
  get: (core) => core.operations.get({ site: 'acme', id: `co_${'0'.repeat(32)}` }),
  list: (core) => core.operations.list({ site: 'acme' }),
  cancel: (core) => core.operations.cancel({ site: 'acme', id: `co_${'0'.repeat(32)}` }),
  wait: (core) => core.operations.wait({ site: 'acme', id: `co_${'0'.repeat(32)}`, until: 'commit', timeoutMs: 0 }),
  recover: (core) => core.operations.recover({ site: 'acme', waitMs: null }),
})) {
  test(`operations.${name}: a grant of another organisation gets FORBIDDEN, no grant UNAUTHORIZED`, async () => {
    assert.equal((await coreErrorOf(call(createCaller(runtime(), { grant: memberOf('other-org') })))).coreError.code, 'FORBIDDEN');
    assert.equal((await coreErrorOf(call(createCaller(runtime(), { grant: null })))).coreError.code, 'UNAUTHORIZED');
  });
}

function abandoned(table, kind) {
  const { row } = table.accept({ kind, org: 'acme-org', site: 'acme', input: {}, principal: 'operator:cli', idempotencyKey: null, requestHash: 'h', leaseUntil: Date.now() + 60_000, now: new Date() });
  const generation = table.claim(row.operation.id, { state: 'queued', generation: 0 }, { host: 'elsewhere', pid: 1, start: null }, Date.now() - 1);
  return { id: row.operation.id, generation };
}

test('get, list and wait: a row past its lease seems to have stopped, until recovery settles it', async () => {
  const table = await openOperationTable(dbPath);
  const gone = abandoned(table, 'unpublish');
  const { row: alive } = table.accept({
    kind: 'unpublish',
    org: 'acme-org',
    site: 'acme',
    input: {},
    principal: 'operator:cli',
    idempotencyKey: null,
    requestHash: 'h',
    leaseUntil: Date.now() + 60_000,
    now: new Date(),
  });
  table.close();
  const caller = createOperatorCaller(runtime());
  const read = (id) => caller.operations.get({ site: 'acme', id });
  assert.deepEqual([(await read(gone.id)).state, (await read(gone.id)).abandoned], ['running', true]);
  assert.equal('abandoned' in (await read(alive.operation.id)), false, 'a live lease');
  const { operations } = await caller.operations.list({ site: 'acme' });
  assert.deepEqual(operations.filter((operation) => operation.abandoned).map((operation) => operation.id), [gone.id]);
  const waited = await caller.operations.wait({ site: 'acme', id: gone.id, until: 'commit', timeoutMs: 0 });
  assert.equal(waited.abandoned, true);
  await caller.operations.recover({ site: 'acme', waitMs: null });
  assert.deepEqual([(await read(gone.id)).state, 'abandoned' in (await read(gone.id))], ['failed', false]);
});

test('recover: what the links say, never a second run; a live lease is left alone', async () => {
  const table = await openOperationTable(dbPath);
  const notStarted = abandoned(table, 'unpublish');
  const committed = abandoned(table, 'rollback');
  const failed = abandoned(table, 'unpublish');
  const { row: alive } = table.accept({ kind: 'unpublish', org: 'acme-org', site: 'acme', input: {}, principal: 'operator:cli', idempotencyKey: null, requestHash: 'h', leaseUntil: Date.now() + 60_000, now: new Date() });
  const engine = openDatabase(dbPath, (db, intent) => db.prepare('INSERT INTO core_operation_links (operation_id, kind, ref) VALUES (?, ?, ?)').run(intent.requested_by, 'intent', intent.operation_id));
  const at = new Date().toISOString();
  engine.insertIntent({ operation_id: 'op_c', kind: 'rollback_full', channel: 'live', requested_by: committed.id, pages: [], target: { generation: 7, site_release: 'sr_7' } }, 'invalidation_pending', at);
  engine.insertIntent({ operation_id: 'op_f', kind: 'unpublish', channel: 'live', requested_by: failed.id, pages: [], error_code: 'PUBLISH_NOT_LIVE' }, 'failed', at, 'Page "home" is not live; nothing to unpublish.');
  engine.close();

  publisherCalls.length = 0;
  const answer = await recoverSite(runtime(), site, { waitMs: null });
  assert.deepEqual(publisherCalls, ['recover'], 'the engine recovered; nothing ran again');
  const byId = new Map(answer.operations.map((operation) => [operation.id, operation]));
  assert.equal(byId.get(notStarted.id).error.code, 'NOT_STARTED');
  assert.equal(byId.get(committed.id).state, 'succeeded');
  assert.deepEqual([byId.get(committed.id).result.siteRelease, byId.get(committed.id).result.generation, byId.get(committed.id).result.state], ['sr_7', 7, 'invalidation_pending']);
  assert.equal(byId.get(committed.id).delivery.state, 'pending');
  assert.equal(byId.get(failed.id).error.code, 'PUBLISH_NOT_LIVE');
  assert.equal(byId.get(failed.id).error.category, 'not_found');
  assert.equal(byId.has(alive.operation.id), false);
  assert.equal(table.get('acme', alive.operation.id).operation.state, 'queued');
  // The old worker can no longer write.
  assert.equal(table.finish(committed.id, committed.generation, { state: 'failed' }, new Date()), false);

  // Once the engine refreshed the cache, the next recovery says so.
  const again = openDatabase(dbPath);
  const intent = again.loadIntent('op_c');
  again.saveIntent({ ...intent, invalidation: { state: 'acknowledged' } }, at, 'done');
  again.close();
  const later = await recoverSite(runtime(), site, { waitMs: null });
  assert.deepEqual(later.operations.map((operation) => [operation.id, operation.delivery]), [[committed.id, { state: 'done' }]]);
  table.close();
});

test('recover: a sync is decided by its attempts and the selection', async () => {
  const table = await openOperationTable(dbPath);
  const sync = abandoned(table, 'sync');
  const db = new DatabaseSync(dbPath);
  const link = (linkDb, sequence) => linkDb.prepare('INSERT INTO core_operation_links (operation_id, kind, ref) VALUES (?, ?, ?)').run(sync.id, 'attempt', `content#${sequence}`);
  beginAttempt(db, { site: 'acme', source: 'content', configDigest: `sha256:${'0'.repeat(64)}`, now: () => new Date(), link });
  assert.throws(() => beginAttempt(db, { site: 'acme', source: 'other', configDigest: `sha256:${'0'.repeat(64)}`, now: () => new Date(), link: () => { throw new Error('refused'); } }), /refused/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM source_attempts WHERE source = 'other'").get().n, 0, 'the attempt went with its link');
  db.close();
  const answer = await recoverSite(runtime(), site, { waitMs: null });
  const operation = answer.operations.find((candidate) => candidate.id === sync.id);
  assert.equal(operation.state, 'failed');
  assert.equal(operation.error.code, 'SOURCE_SYNC_INTERRUPTED');
  assert.deepEqual(operation.steps, [{ name: 'sync content', state: 'failed' }]);
  table.close();
});

test('a failing cache refresh changes only the delivery: the committed outcome stays', async () => {
  const executor = createExecutor({
    handlers: {
      unpublish: async () => ({
        outcome: { state: 'succeeded', result: { siteRelease: 'sr_2' }, delivery: { state: 'pending' } },
        deliver: async () => {
          throw new Error('purge exploded');
        },
      }),
    },
  });
  const accepted = await executor.submit(submission());
  await executor.close();
  const { operation } = await rowOf(accepted.id);
  assert.equal(operation.state, 'succeeded');
  assert.deepEqual(operation.result, { siteRelease: 'sr_2' });
  assert.equal(operation.delivery.state, 'pending');
  assert.match(operation.delivery.reason, /could not run/);
  assert.equal(operation.error, undefined);
});

test('close() waits for a request still being admitted: it is refused or it runs, never left queued', async () => {
  let ran = 0;
  const executor = createExecutor({ handlers: { unpublish: async () => ((ran += 1), { outcome: { state: 'succeeded' } }) } });
  const slow = runtime();
  const settings = slow.siteSettings;
  slow.siteSettings = async (id) => (await new Promise((resolve) => setTimeout(resolve, 50)), settings(id));
  const submitted = executor.submit(submission({ runtime: slow }));
  await executor.close();
  await assert.rejects(submitted, /closed/);
  assert.equal(ran, 0);
  const table = await openOperationTable(dbPath);
  assert.deepEqual(table.list('acme', 10), [], 'no row was accepted');
  table.close();
});

test('recover does not take a row whose lease was renewed while it waited for the state lock', async () => {
  const table = await openOperationTable(dbPath);
  const sync = abandoned(table, 'sync');
  let release;
  const held = withStateLease({ dbPath, lockWaitMs: 2000 }, 'test holds the lock', () => new Date(), () => new Promise((resolve) => (release = resolve)));
  await until(() => release);
  const recovering = recoverSite(runtime(), site, { waitMs: null });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(table.renew(sync.id, sync.generation, Date.now() + 60_000), true, 'the owner renews while recovery waits');
  release();
  await held;
  const answer = await recovering;
  assert.equal(answer.operations.some((operation) => operation.id === sync.id), false);
  const row = table.get('acme', sync.id);
  assert.equal(row.operation.state, 'running');
  assert.equal(row.claimGeneration, sync.generation, 'still the owner’s claim');
  table.close();
});

test('recover: a sync selected before a crash stays selected after a newer selection replaced it', async () => {
  await mkdir(path.join(dir, 'sources', 'content', 'snapshots'), { recursive: true });
  const table = await openOperationTable(dbPath);
  const crashed = abandoned(table, 'sync');
  const db = new DatabaseSync(dbPath);
  const digest = `sha256:${'0'.repeat(64)}`;
  const settings = { id: 'acme', stateDir: dir };
  const link = (linkDb, sequence) => linkDb.prepare('INSERT INTO core_operation_links (operation_id, kind, ref) VALUES (?, ?, ?)').run(crashed.id, 'attempt', `content#${sequence}`);
  const first = beginAttempt(db, { site: 'acme', source: 'content', configDigest: digest, now: () => new Date(), link });
  // Selected, then the process died before the attempt's outcome was written.
  await selectWithEvidence(db, settings, 'content', { snapshot: `ss_${'1'.repeat(32)}`, configDigest: digest, sequence: first, currentConfigDigest: digest });
  const second = beginAttempt(db, { site: 'acme', source: 'content', configDigest: digest, now: () => new Date() });
  await selectWithEvidence(db, settings, 'content', { snapshot: `ss_${'2'.repeat(32)}`, configDigest: digest, sequence: second, currentConfigDigest: digest });
  db.close();
  const answer = await recoverSite(runtime(), site, { waitMs: null });
  const operation = answer.operations.find((candidate) => candidate.id === crashed.id);
  assert.equal(operation.state, 'succeeded', JSON.stringify(operation));
  assert.deepEqual(operation.steps, [{ name: 'sync content', state: 'succeeded' }]);
  table.close();
});

test('recover: an error after the selection (its outcome recorded as failed) does not undo the selection, also after a newer one', async () => {
  await mkdir(path.join(dir, 'sources', 'docs', 'snapshots'), { recursive: true });
  const table = await openOperationTable(dbPath);
  const crashed = abandoned(table, 'sync');
  const db = new DatabaseSync(dbPath);
  const digest = `sha256:${'0'.repeat(64)}`;
  const settings = { id: 'acme', stateDir: dir };
  const link = (linkDb, sequence) => linkDb.prepare('INSERT INTO core_operation_links (operation_id, kind, ref) VALUES (?, ?, ?)').run(crashed.id, 'attempt', `docs#${sequence}`);
  const first = beginAttempt(db, { site: 'acme', source: 'docs', configDigest: digest, now: () => new Date(), link });
  await selectWithEvidence(db, settings, 'docs', { snapshot: `ss_${'3'.repeat(32)}`, configDigest: digest, sequence: first, currentConfigDigest: digest });
  // What the coordinator records when a write after the selection throws.
  finishAttempt(db, { site: 'acme', source: 'docs', sequence: first, now: () => new Date(), status: 'failed', code: 'SOURCE_SYNC_FAILED', snapshot: null, revision: null, binding: null, items: 0, errors: 1, warnings: 0, failedItems: [], diagnostics: [] });
  const second = beginAttempt(db, { site: 'acme', source: 'docs', configDigest: digest, now: () => new Date() });
  await selectWithEvidence(db, settings, 'docs', { snapshot: `ss_${'4'.repeat(32)}`, configDigest: digest, sequence: second, currentConfigDigest: digest });
  db.close();
  const answer = await recoverSite(runtime(), site, { waitMs: null });
  const operation = answer.operations.find((candidate) => candidate.id === crashed.id);
  assert.equal(operation.state, 'succeeded', JSON.stringify(operation));
  table.close();
});

test('recover: branch operations are decided by the branch manager’s intents, and a deletion by its own retirement on the branch', async () => {
  const { openBranchDatabase } = await import('../../dist/branches/db.js');
  const table = await openOperationTable(dbPath);
  const selected = abandoned(table, 'branches.update');
  const preparedOnly = abandoned(table, 'branches.update');
  const refused = abandoned(table, 'branches.update');
  const deleted = abandoned(table, 'branches.remove');
  const notDeleted = abandoned(table, 'branches.remove');
  for (const { id, generation } of [selected, preparedOnly]) table.progress(id, generation, { steps: [{ name: 'prepare', state: 'succeeded' }, { name: 'select', state: 'running' }] });
  const link = (id, kind, ref) => table.addLink(id, table.get('acme', id).claimGeneration, kind, ref);
  const engine = openDatabase(dbPath);
  const at = new Date().toISOString();
  for (const [id, op] of [[selected.id, 'op_p1'], [preparedOnly.id, 'op_p2']]) {
    engine.insertIntent({ operation_id: op, kind: 'code_prepare', channel: null, requested_by: 'operator:cli', pages: [] }, 'done', at);
    link(id, 'intent', op);
  }
  engine.close();
  const branches = openBranchDatabase(dbPath);
  const intent = (operationId, branch) => ({ operation_id: operationId, kind: 'branch_select', branch, label: branch, requested_by: 'operator:cli', base: { generation: 1, selection: null, ref_token: null }, target: { generation: 2, selection: `sel_${'a'.repeat(32)}`, code_release: `cd_${'c'.repeat(64)}`, source_revision: `git:${'1'.repeat(40)}` }, selection_record: {}, ref_body: '{}', state: 'requested' });
  const done = intent('op_b1', 'feature');
  branches.insert(done, at, (db, intentId) => db.prepare('INSERT INTO core_operation_links (operation_id, kind, ref) VALUES (?, ?, ?)').run(selected.id, 'branch', intentId));
  branches.transition(done, 'done', at);
  const conflict = intent('op_b2', 'other');
  branches.insert(conflict, at, (db, intentId) => db.prepare('INSERT INTO core_operation_links (operation_id, kind, ref) VALUES (?, ?, ?)').run(refused.id, 'branch', intentId));
  branches.transition(conflict, 'failed', at, { code: 'BRANCH_CONFLICT', message: 'Branch other changed.' });
  branches.close();
  const evidence = (branch, retirement) => JSON.stringify({ branch, retirement, sequence: null, before: { generation: 1, selection: `sel_${'b'.repeat(32)}`, token: 't', retired: false, sequence: null } });
  link(deleted.id, 'branch-delete', evidence('gone', 'op_x'));
  link(notDeleted.id, 'branch-delete', evidence('kept', 'op_y'));

  const resolved = [];
  const withBranches = () => ({ ...runtime(), openBranches: async () => ({ recover: async () => [], resolve: async (branch) => (resolved.push(branch), { retired: branch === 'gone' ? { operation: 'op_x', at } : null, sequence: null }), close: () => {} }) });
  const answer = await recoverSite(withBranches(), site, { waitMs: null });
  const byId = new Map(answer.operations.map((operation) => [operation.id, operation]));
  assert.equal(byId.get(selected.id).state, 'succeeded');
  assert.deepEqual(byId.get(selected.id).steps, [{ name: 'prepare', state: 'succeeded' }, { name: 'select', state: 'succeeded' }]);
  assert.deepEqual([byId.get(selected.id).result.state, byId.get(selected.id).result.generation, byId.get(selected.id).result.codeRelease], ['done', 2, `cd_${'c'.repeat(64)}`]);
  assert.equal(byId.get(preparedOnly.id).state, 'failed');
  assert.equal(byId.get(preparedOnly.id).error.code, 'BRANCH_NOT_SELECTED');
  assert.deepEqual(byId.get(preparedOnly.id).steps, [{ name: 'prepare', state: 'succeeded' }, { name: 'select', state: 'failed' }]);
  assert.deepEqual([byId.get(refused.id).state, byId.get(refused.id).error.code, byId.get(refused.id).error.category], ['failed', 'BRANCH_CONFLICT', 'conflict']);
  assert.equal(byId.get(deleted.id).state, 'succeeded');
  assert.deepEqual([byId.get(notDeleted.id).state, byId.get(notDeleted.id).error.code], ['failed', 'BRANCH_INTERRUPTED']);
  assert.deepEqual(resolved.sort(), ['gone', 'kept'], 'read, never deleted again');
  table.close();
});
