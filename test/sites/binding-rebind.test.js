// The sanctioned rewrites of a state binding (src/sites/binding-rebind.ts): the old record is archived
// first, then replaced whole; done again it changes nothing; a state bound to another site is refused and
// left as it is. After the rewrite, the binding check refuses the old storage settings (the fence), also the
// check every writer makes inside its state lease (src/sites/binding-guard.ts). A cancelled move puts the
// archived record back (a new one when the archive is gone), and the old settings write again.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { checkBinding, writeStateBinding, writeStoreBinding } from '../../dist/sites/binding.js';
import { createBranchManager } from '../../dist/branches/index.js';
import { guardStateBinding } from '../../dist/sites/binding-guard.js';
import { rebindState, reboundArchive, restoreState } from '../../dist/sites/binding-rebind.js';
import { createMemoryStore } from '../../dist/store/index.js';

const dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-rebind-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const OLD = 'http://127.0.0.1:8333/old-bucket';
const NEW = 'http://127.0.0.1:8333/new-bucket';
const siteAt = (stateDir, storageTarget) => ({
  id: 'a',
  storageTarget,
  stateDir,
  dbPath: path.join(stateDir, 'publisher.sqlite'),
  store: { bucket: storageTarget.split('/').pop() },
});
const bindingFile = (stateDir) => path.join(stateDir, 'site-binding.json');
const createdAt = '2026-12-01T00:00:00.000Z';

test('archives the old record, then binds the state to the new storage; again: nothing changes', async () => {
  const stateDir = path.join(dir, 'state-1');
  await writeStateBinding(siteAt(stateDir, OLD), { createdAt, adopted: true });
  const before = readFileSync(bindingFile(stateDir), 'utf8');
  assert.equal(await rebindState({ id: 'a', stateDir }, NEW, 'move-sm_1'), 'rebound');
  assert.equal(readFileSync(reboundArchive(stateDir, 'move-sm_1'), 'utf8'), before, 'the old record, whole');
  const now = JSON.parse(readFileSync(bindingFile(stateDir), 'utf8'));
  assert.deepEqual([now.site, now.storage_target, now.adopted], ['a', NEW, true]);
  const after = readFileSync(bindingFile(stateDir), 'utf8');
  assert.equal(await rebindState({ id: 'a', stateDir }, NEW, 'move-sm_1'), 'already');
  assert.equal(readFileSync(bindingFile(stateDir), 'utf8'), after);
  assert.deepEqual(
    readdirSync(stateDir).filter((name) => name.endsWith('.tmp')),
    [],
    'no temporary file left',
  );
});

test('a state bound to another site is refused and left as it is', async () => {
  const stateDir = path.join(dir, 'state-2');
  await writeStateBinding({ ...siteAt(stateDir, OLD), id: 'z' }, { createdAt, adopted: false });
  const before = readFileSync(bindingFile(stateDir), 'utf8');
  await assert.rejects(rebindState({ id: 'a', stateDir }, NEW, 'move-sm_2'), { code: 'SITE_STATE_CONFLICT' });
  assert.equal(readFileSync(bindingFile(stateDir), 'utf8'), before);
  assert.equal(existsSync(path.join(stateDir, 'archive')), false);
  await assert.rejects(rebindState({ id: 'a', stateDir: path.join(dir, 'none') }, NEW, 'x'), {
    code: 'SITE_STATE_CONFLICT',
  });
});

test('the fence: after the rebind, settings that still name the old storage cannot write', async () => {
  const stateDir = path.join(dir, 'state-3');
  const old = siteAt(stateDir, OLD);
  const store = createMemoryStore();
  await writeStoreBinding(store, old, { createdAt, adopted: false });
  await writeStateBinding(old, { createdAt, adopted: false });
  await checkBinding({ store, site: old, intent: 'use' });
  await rebindState({ id: 'a', stateDir }, NEW, 'move-sm_3');
  await assert.rejects(checkBinding({ store, site: old, intent: 'use' }), { code: 'SITE_STATE_CONFLICT' });
});

test('the check inside the lease: settings that name other storage than the binding are refused', async () => {
  const stateDir = path.join(dir, 'state-4');
  const old = siteAt(stateDir, OLD);
  await guardStateBinding(old);
  await writeStateBinding(old, { createdAt, adopted: false });
  await guardStateBinding(old);
  await rebindState({ id: 'a', stateDir }, NEW, 'move-sm_4');
  await assert.rejects(guardStateBinding(old), { code: 'SITE_STATE_CONFLICT' });
  await guardStateBinding({ ...old, storageTarget: NEW });
});

test('the branch manager checks its guard inside its lease, before any write', async () => {
  const stateDir = path.join(dir, 'state-5');
  const store = createMemoryStore();
  const refused = Object.assign(new Error('moved'), { code: 'SITE_STATE_CONFLICT' });
  const writeGuard = async () => Promise.reject(refused);
  const branches = await createBranchManager({ store, dbPath: path.join(stateDir, 'publisher.sqlite'), writeGuard });
  try {
    await assert.rejects(branches.bootstrap({ branch: 'main' }), refused);
    assert.deepEqual(store.keys(), [], 'nothing written');
  } finally {
    branches.close();
  }
});

test('a cancel puts the archived record back whole; again: nothing changes; the old settings write again', async () => {
  const stateDir = path.join(dir, 'state-6');
  const old = siteAt(stateDir, OLD);
  const store = createMemoryStore();
  await writeStoreBinding(store, old, { createdAt, adopted: true });
  await writeStateBinding(old, { createdAt, adopted: true });
  const before = readFileSync(bindingFile(stateDir), 'utf8');
  await rebindState({ id: 'a', stateDir }, NEW, 'move-sm_6');
  const back = { from: OLD, to: NEW };
  assert.equal(await restoreState({ id: 'a', stateDir }, back, 'move-sm_6'), 'restored');
  assert.equal(readFileSync(bindingFile(stateDir), 'utf8'), before, 'the archived record, whole');
  assert.equal(await restoreState({ id: 'a', stateDir }, back, 'move-sm_6'), 'already');
  await checkBinding({ store, site: old, intent: 'use' });
  assert.deepEqual(
    readdirSync(stateDir).filter((name) => name.endsWith('.tmp')),
    [],
    'no temporary file left',
  );
});

test('a cancel without its archive writes a new record; storage the move did not name is refused', async () => {
  const stateDir = path.join(dir, 'state-7');
  await writeStateBinding(siteAt(stateDir, OLD), { createdAt, adopted: false });
  await rebindState({ id: 'a', stateDir }, NEW, 'move-sm_7');
  rmSync(path.join(stateDir, 'archive'), { recursive: true });
  assert.equal(await restoreState({ id: 'a', stateDir }, { from: OLD, to: NEW }, 'move-sm_7'), 'restored');
  const now = JSON.parse(readFileSync(bindingFile(stateDir), 'utf8'));
  assert.deepEqual([now.site, now.storage_target, now.adopted], ['a', OLD, false]);
  const other = { from: 'http://127.0.0.1:8333/third', to: NEW };
  await assert.rejects(restoreState({ id: 'a', stateDir }, other, 'move-sm_7'), { code: 'SITE_STATE_CONFLICT' });
  assert.equal(JSON.parse(readFileSync(bindingFile(stateDir), 'utf8')).storage_target, OLD);
});
