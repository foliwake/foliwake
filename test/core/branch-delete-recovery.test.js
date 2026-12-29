// A branch deletion as a core operation, against a memory store and a real state database:
// the claim is checked under the state lock before the first store write, recovery takes a
// deletion's claim under that lock, and recovery decides from the deletion's own evidence.
// Also: a recovered code preparation keeps what it prepared; an explicit branch expectation is
// checked before the same-target no-op.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

import { branchLabel, branchRefKey, createBranchManager } from '../../dist/branches/index.js';
import { SEQUENCE_LOG_SIZE, trimLog } from '../../dist/branches/deletion.js';
import { removeWith } from '../../dist/core/branches/write-handlers.js';
import { createExecutor } from '../../dist/core/operations/executor.js';
import { recoverSite } from '../../dist/core/operations/recover.js';
import { openOperationTable, unsettledDeletions } from '../../dist/core/operations/table.js';
import { openDatabase } from '../../dist/publish/db.js';
import { withFileLock } from '../../dist/shared/file-lock.js';
import { withStateLease } from '../../dist/sources/snapshots.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanup, fakeCode, readJson, sha, tempDb } from '../branches/helpers.js';
import { operator } from './helpers.js';
import { recoverUnderLock } from './publisher-recovery.js';

after(cleanup);

const site = { id: 'acme', org: 'acme-org', privateValues: { words: [] } };
const BRANCH = 'feature/x';
let dbPath;
let store;
let manager;
let selection;

beforeEach(async () => {
  dbPath = await tempDb();
  store = createMemoryStore();
  manager = await createBranchManager({ store, dbPath, lockWaitMs: 5000 });
  const selected = await manager.select({ branch: BRANCH, codeRelease: await fakeCode(store), sourceRevision: sha(), requestedBy: 'test' });
  assert.equal(selected.state, 'done');
  selection = selected.selection;
});

const fakePublisher = {
  recover: (options) => recoverUnderLock({ dbPath, lockWaitMs: 5000 }, options),
  runInvalidations: async () => ({ processed: 0, pending: 0 }),
  status: async () => ({ live: null, pendingInvalidations: 0 }),
  close: () => {},
};
const runtime = () => ({
  logDetail: () => {},
  sites: async () => [site],
  siteSettings: async () => ({ id: 'acme', dbPath, stateDir: dbPath, lockWaitMs: 5000 }),
  openPublisher: async () => fakePublisher,
  openBranches: async () => createBranchManager({ store, dbPath, lockWaitMs: 5000 }),
});
const refOf = () => readJson(store, branchRefKey(branchLabel(BRANCH)));
const until = async (check) => {
  for (let i = 0; i < 300; i++) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('condition not reached');
};
const linksOf = (table, id) => table.links(id);

/** A row whose worker is gone (lease over), as recovery finds it. */
function abandoned(table, kind) {
  const { row } = table.accept({ kind, org: 'acme-org', site: 'acme', input: {}, principal: 'operator:cli', idempotencyKey: null, requestHash: 'h', leaseUntil: Date.now() + 60_000, now: new Date() });
  const generation = table.claim(row.operation.id, { state: 'queued', generation: 0 }, { host: 'elsewhere', pid: 1, start: null }, Date.now() - 1);
  return { id: row.operation.id, generation };
}

/** What the executor gives the deletion, for a row recovery will find abandoned (the worker "dies" after it). */
const workFor = (id, expect, linkHook = () => {}) => ({
  operation: { id },
  principal: 'operator:cli',
  input: { site: 'acme', branch: BRANCH, expect },
  site,
  settings: { id: 'acme' },
  commitBoundary: () => 'ok',
  linkBranchDelete: (db, evidence) => {
    db.prepare('INSERT INTO core_operation_links (operation_id, kind, ref) VALUES (?, ?, ?)').run(id, 'branch-delete', evidence);
    linkHook();
  },
});

test('a deletion that lost its claim while it waited for the state lock deletes nothing', async () => {
  const executor = createExecutor({ handlers: { 'branches.remove': (work) => removeWith(work, manager) } });
  let release;
  const held = withStateLease({ dbPath, lockWaitMs: 5000 }, 'test holds the lock', () => new Date(), () => new Promise((resolve) => (release = resolve)));
  await until(() => release);
  const accepted = await executor.submit({ runtime: runtime(), grant: operator, site, kind: 'branches.remove', input: { site: 'acme', branch: BRANCH, expect: { selection } }, idempotencyKey: null });
  const table = await openOperationTable(dbPath);
  const running = await until(() => (table.get('acme', accepted.id).operation.state === 'running' ? table.get('acme', accepted.id) : null));
  // Recovery (or another executor) takes the claim while the worker waits for the lock.
  assert.equal(table.claim(accepted.id, { state: 'running', generation: running.claimGeneration }, { host: 'elsewhere', pid: 1, start: null }, Date.now() + 60_000), running.claimGeneration + 1);
  release();
  await held;
  await executor.close();
  assert.equal((await refOf()).retired, undefined, 'the branch is still previewed');
  assert.deepEqual(linksOf(table, accepted.id), [], 'no evidence linked');
  assert.equal(table.get('acme', accepted.id).operation.state, 'running', 'left to its new owner');
  table.close();
});

test('a cancel request recorded before the deletion’s first write stops it: cancelled, nothing deleted', async () => {
  const table = await openOperationTable(dbPath);
  const { id } = abandoned(table, 'branches.remove');
  const work = { ...workFor(id, { selection }), commitBoundary: () => 'cancelled' };
  const { outcome } = await removeWith(work, manager);
  assert.equal(outcome.state, 'cancelled');
  assert.equal((await refOf()).retired, undefined);
  assert.deepEqual(linksOf(table, id), []);
  table.close();
});

test('recovery takes a deletion’s claim only under the state lock; a lease renewed meanwhile stays its owner’s', async () => {
  const table = await openOperationTable(dbPath);
  const deletion = abandoned(table, 'branches.remove');
  let release;
  const held = withStateLease({ dbPath, lockWaitMs: 5000 }, 'a deletion holds the lock', () => new Date(), () => new Promise((resolve) => (release = resolve)));
  await until(() => release);
  const recovering = recoverSite(runtime(), site, { waitMs: null });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(table.get('acme', deletion.id).claimGeneration, deletion.generation, 'not taken while the lock is held');
  assert.equal(table.renew(deletion.id, deletion.generation, Date.now() + 60_000), true);
  release();
  await held;
  const answer = await recovering;
  assert.equal(answer.operations.some((operation) => operation.id === deletion.id), false);
  assert.equal(table.get('acme', deletion.id).claimGeneration, deletion.generation);
  table.close();
});

test('recovery of a deletion: its own retirement, also after a revival; never another request’s outcome', async () => {
  const table = await openOperationTable(dbPath);

  // 1. Deleted, then the worker died before its outcome was stored; then the branch was revived.
  const deleted = abandoned(table, 'branches.remove');
  assert.equal((await removeWith(workFor(deleted.id, { selection }), manager)).outcome.state, 'succeeded');
  const revived = await manager.select({ branch: BRANCH, codeRelease: await fakeCode(store), sourceRevision: sha(), requestedBy: 'test' });
  assert.equal(revived.state, 'done');
  assert.equal((await refOf()).retired, undefined, 'previewed again');

  // 2. Linked its evidence, then died before its write; another request deleted the branch later.
  const interrupted = abandoned(table, 'branches.remove');
  await assert.rejects(removeWith(workFor(interrupted.id, { selection: revived.selection }, () => { throw new Error('the process stops here'); }), manager), /process stops/);
  assert.equal((await refOf()).retired, undefined, 'its write never happened');
  assert.equal((await manager.remove({ branch: BRANCH, sequence: 10 })).state, 'done', 'another request deletes it');
  assert.deepEqual(linksOf(table, interrupted.id), [], 'the evidence rolled back with the stop');

  // 3. Refused as superseded (sequence 5 < 10) and died before the refusal was stored: no evidence.
  const stale = abandoned(table, 'branches.remove');
  const refused = await removeWith(workFor(stale.id, { sequence: 5 }), manager);
  assert.equal(refused.outcome.error.code, 'BRANCH_SUPERSEDED');

  // 4. Evidence linked, the worker died before its write landed (the hook ran; the link stays), branch retired by someone else.
  const linkedOnly = abandoned(table, 'branches.remove');
  const other = (await refOf()).retired.operation;
  table.addLink(linkedOnly.id, linkedOnly.generation, 'branch-delete', JSON.stringify({ branch: BRANCH, retirement: 'op_never_written', sequence: null, before: { generation: 2, selection: revived.selection, token: 't', retired: false, sequence: null } }));

  // 5. A link from before the evidence format: no proof either way.
  const legacy = abandoned(table, 'branches.remove');
  table.addLink(legacy.id, legacy.generation, 'branch-delete', BRANCH);

  const answer = await recoverSite(runtime(), site, { waitMs: null });
  const byId = new Map(answer.operations.map((operation) => [operation.id, operation]));
  assert.deepEqual([byId.get(deleted.id).state, byId.get(deleted.id).result.state], ['succeeded', 'done'], 'its retirement, proven by the revival that started from it');
  assert.deepEqual([byId.get(interrupted.id).state, byId.get(interrupted.id).error.code], ['failed', 'NOT_STARTED']);
  assert.deepEqual([byId.get(stale.id).state, byId.get(stale.id).error.code], ['failed', 'NOT_STARTED'], 'not the earlier request’s deletion');
  assert.notEqual(other, 'op_never_written');
  assert.deepEqual([byId.get(linkedOnly.id).state, byId.get(linkedOnly.id).error.code], ['failed', 'BRANCH_INTERRUPTED'], 'retired by another operation');
  assert.deepEqual([byId.get(legacy.id).state, byId.get(legacy.id).error.code], ['failed', 'BRANCH_INTERRUPTED']);
  table.close();
});

test('recovery of a sequence-only deletion (branch already retired): its own write, after later writes; never another request’s', async () => {
  const table = await openOperationTable(dbPath);
  assert.equal((await manager.remove({ branch: BRANCH, sequence: 5 })).state, 'done', 'retired at sequence 5');

  // A records sequence 10 on the retired ref, then the worker dies before its outcome is stored.
  const recorded = abandoned(table, 'branches.remove');
  const first = await removeWith(workFor(recorded.id, { sequence: 10 }), manager);
  assert.deepEqual([first.outcome.state, first.outcome.result.state], ['succeeded', 'noop']);
  const evidence = JSON.parse(linksOf(table, recorded.id)[0].ref);
  assert.deepEqual((await refOf()).sequence_log, [{ sequence: 10, operation: evidence.retirement }]);

  // A second, unrelated deletion with the same sequence that stopped before its write.
  const stopped = abandoned(table, 'branches.remove');
  table.addLink(stopped.id, stopped.generation, 'branch-delete', JSON.stringify({ branch: BRANCH, retirement: 'op_never_written', sequence: 10, before: { generation: 1, selection, token: 't', retired: true, sequence: 5 } }));

  // Later writes: another request records 11; then an update revives the branch at 12.
  assert.equal((await manager.remove({ branch: BRANCH, sequence: 11 })).state, 'noop');
  assert.equal((await refOf()).sequence, 11);
  let answer = await recoverSite(runtime(), site, { waitMs: null });
  let byId = new Map(answer.operations.map((operation) => [operation.id, operation]));
  assert.deepEqual([byId.get(recorded.id).state, byId.get(recorded.id).result.state], ['succeeded', 'noop'], 'its write, though the ref now says 11');
  assert.deepEqual([byId.get(stopped.id).state, byId.get(stopped.id).error.code], ['failed', 'BRANCH_INTERRUPTED'], 'sequence 10 was written by another request');

  // The same after a revival replaced the retired ref (its intent keeps the log).
  const later = abandoned(table, 'branches.remove');
  const bump = await removeWith(workFor(later.id, { sequence: 12 }), manager);
  assert.equal(bump.outcome.state, 'succeeded');
  const revived = await manager.select({ branch: BRANCH, codeRelease: await fakeCode(store), sourceRevision: sha(), requestedBy: 'test', sequence: 13 });
  assert.equal(revived.state, 'done');
  assert.equal((await refOf()).sequence_log, undefined, 'the revived ref starts a new log');
  answer = await recoverSite(runtime(), site, { waitMs: null });
  byId = new Map(answer.operations.map((operation) => [operation.id, operation]));
  assert.equal(byId.get(later.id).state, 'succeeded', 'proven by the revival’s base');
  table.close();
});

test('a sequence log over its size never evicts the entry of a deletion still waiting for recovery', async () => {
  const table = await openOperationTable(dbPath);
  assert.equal((await manager.remove({ branch: BRANCH, sequence: 5 })).state, 'done');
  // A records sequence 10 and dies before its outcome is stored.
  const recorded = abandoned(table, 'branches.remove');
  assert.equal((await removeWith(workFor(recorded.id, { sequence: 10 }), manager)).outcome.state, 'succeeded');
  const mine = JSON.parse(linksOf(table, recorded.id)[0].ref).retirement;
  // A finished deletion's entry, which may go.
  const settled = abandoned(table, 'branches.remove');
  assert.equal((await removeWith(workFor(settled.id, { sequence: 11 }), manager)).outcome.state, 'succeeded');
  const settledId = JSON.parse(linksOf(table, settled.id)[0].ref).retirement;
  table.finish(settled.id, settled.generation, { state: 'succeeded' }, new Date());
  // 40 more sequence-only deletions through core (more than the log keeps).
  for (let sequence = 12; sequence < 52; sequence++) assert.equal((await manager.remove({ branch: BRANCH, sequence, retain: unsettledDeletions })).state, 'noop');
  const log = (await refOf()).sequence_log;
  assert.equal(log.length, SEQUENCE_LOG_SIZE);
  assert.equal(log.some((entry) => entry.operation === mine), true, 'kept: its operation is not finished');
  assert.equal(log.some((entry) => entry.operation === settledId), false, 'a finished one is evicted');
  assert.equal(log.at(-1).sequence, 51);
  const answer = await recoverSite(runtime(), site, { waitMs: null });
  assert.deepEqual([answer.operations.find((operation) => operation.id === recorded.id).state], ['succeeded']);
  table.close();
});

test('trimLog drops the oldest unkept entries, never the newest; all kept, it grows', () => {
  const entries = (n) => Array.from({ length: n }, (_, i) => ({ sequence: i + 1, operation: `op_${i + 1}` }));
  assert.deepEqual(trimLog(entries(SEQUENCE_LOG_SIZE + 2), new Set(['op_1'])).map((entry) => entry.sequence).slice(0, 3), [1, 4, 5]);
  const all = entries(SEQUENCE_LOG_SIZE + 3);
  assert.equal(trimLog(all, new Set(all.map((entry) => entry.operation))).length, SEQUENCE_LOG_SIZE + 3);
});

test('recovery of a deletion that committed: the ref carries its retirement', async () => {
  const table = await openOperationTable(dbPath);
  const deleted = abandoned(table, 'branches.remove');
  assert.equal((await removeWith(workFor(deleted.id, { selection }), manager)).outcome.state, 'succeeded');
  const evidence = JSON.parse(linksOf(table, deleted.id)[0].ref);
  assert.equal((await refOf()).retired.operation, evidence.retirement);
  assert.deepEqual([evidence.before.selection, evidence.before.retired], [selection, false]);
  const answer = await recoverSite(runtime(), site, { waitMs: null });
  assert.equal(answer.operations.find((operation) => operation.id === deleted.id).state, 'succeeded');
  table.close();
});

test('a recovered code preparation keeps the code release and commit it prepared', async () => {
  const table = await openOperationTable(dbPath);
  const prepared = abandoned(table, 'code.prepare');
  const code = `cd_${'e'.repeat(64)}`;
  const revision = `git:${'7'.repeat(40)}`;
  const engine = openDatabase(dbPath);
  engine.insertIntent({ operation_id: 'op_prep', kind: 'code_prepare', channel: null, requested_by: 'operator:cli', pages: [], code_release: code, source_revision: revision }, 'done', new Date().toISOString());
  engine.close();
  table.addLink(prepared.id, prepared.generation, 'intent', 'op_prep');
  const answer = await recoverSite(runtime(), site, { waitMs: null });
  const operation = answer.operations.find((candidate) => candidate.id === prepared.id);
  assert.equal(operation.state, 'succeeded');
  assert.deepEqual([operation.result.codeRelease, operation.result.sourceRevision], [code, revision]);
  table.close();
});

// A deploy's row is taken only under the site's deploy lock (src/core/operations/recover.ts): the state folder holds it.
const deployRuntime = () => ({ ...runtime(), siteSettings: async () => ({ id: 'acme', dbPath, stateDir: path.dirname(dbPath), lockWaitMs: 5000 }) });

test('a deploy whose process is gone is failed DEPLOY_INTERRUPTED with its running step failed; it is never run again', async () => {
  const table = await openOperationTable(dbPath);
  const deploy = abandoned(table, 'code.deploy');
  const steps = [{ name: 'codePrepare', state: 'succeeded' }, { name: 'liveCheck', state: 'succeeded' }, { name: 'rebuild', state: 'running' }, { name: 'review', state: 'pending' }, { name: 'release', state: 'pending' }];
  table.progress(deploy.id, deploy.generation, { steps, stage: 'rebuild: 4 of 9 pages' });
  const answer = await recoverSite(deployRuntime(), site, { waitMs: null });
  const operation = answer.operations.find((candidate) => candidate.id === deploy.id);
  assert.deepEqual([operation.state, operation.error.code, operation.error.retryable], ['failed', 'DEPLOY_INTERRUPTED', true]);
  assert.deepEqual(operation.steps.map((step) => step.state), ['succeeded', 'succeeded', 'failed', 'pending', 'pending']);
  table.close();
});

test('a deploy row whose lease ran out is not taken while a deploy holds the site\'s deploy lock', async () => {
  const table = await openOperationTable(dbPath);
  const deploy = abandoned(table, 'code.deploy');
  let free;
  const held = withFileLock(path.join(path.dirname(dbPath), 'code-deploy.lock'), () => new Promise((resolve) => (free = resolve)));
  await new Promise((resolve) => setTimeout(resolve, 20));
  const busy = await recoverSite(deployRuntime(), site, { waitMs: null });
  assert.equal(busy.operations.some((candidate) => candidate.id === deploy.id), false);
  assert.equal(table.get('acme', deploy.id).operation.state, 'running', 'left to the deploy that holds the lock');
  free();
  await held;
  const taken = await recoverSite(deployRuntime(), site, { waitMs: null });
  assert.equal(taken.operations.find((candidate) => candidate.id === deploy.id).error.code, 'DEPLOY_INTERRUPTED');
  table.close();
});

test('branch update: an explicit expectation is checked before the same-target no-op; sequence re-runs stay no-ops', async () => {
  const head = await manager.resolve(BRANCH);
  const same = { branch: BRANCH, codeRelease: head.codeRelease, sourceRevision: head.sourceRevision, requestedBy: 'test' };
  for (const expectSelection of [null, `sel_${'0'.repeat(32)}`]) {
    const refused = await manager.select({ ...same, expectSelection });
    assert.deepEqual([refused.state, refused.code], ['failed', 'BRANCH_CONFLICT'], String(expectSelection));
  }
  assert.equal((await manager.select({ ...same, expectSelection: selection })).state, 'noop', 'the selection seen: a no-op');
  const ordered = await manager.select({ ...same, codeRelease: await fakeCode(store), sequence: 7 });
  assert.equal(ordered.state, 'done');
  assert.equal((await manager.select({ ...same, codeRelease: ordered.codeRelease, sequence: 7 })).state, 'noop', 'the same sequence again: a re-run');
});
