// Why a plan could not be read (removal/plan-read.ts), and when that says for certain that there is no storage.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { RemovalServer, failure } from './source-removal-server.js';
import { importSource } from './ts-source.js';

const { isStorageAbsent, readPlan } = await importSource('screens/sources/removal/plan-read.ts');

/** Core with one answer of `sites.list`; it counts how often that was asked. */
function coreWith(binding) {
  const core = { asked: 0 };
  core.sites = async () => {
    core.asked += 1;
    if (binding === undefined) throw failure('NETWORK');
    return {
      sites: [
        { id: 'b', binding: 'none (bucket not created yet)' },
        { id: 'a', binding },
      ],
    };
  };
  return core;
}

test('a plan, or the code of what refused it', async () => {
  const plan = new RemovalServer().plan();
  const read = (removeSourcePlan) => readPlan({ removeSourcePlan }, 'a', 'drive');
  assert.deepEqual(await read(async () => plan), { plan, code: null });
  assert.deepEqual(await read(async () => ({})), { plan: null, code: 'ANSWER_UNUSABLE' });
  const missing = async () => {
    throw failure('STORE_MISSING');
  };
  assert.deepEqual(await read(missing), { plan: null, code: 'STORE_MISSING' });
});

test('storage that is not there is known by its own code, without another read', async () => {
  const core = coreWith('none');
  assert.equal(await isStorageAbsent(core, 'a', 'STORE_MISSING'), true);
  assert.equal(await isStorageAbsent(core, 'a', 'NETWORK'), false);
  assert.equal(core.asked, 0);
});

for (const [binding, expected] of [
  ['none (bucket not created yet)', true],
  ['unreadable: STORE_UNAVAILABLE', false],
  ['none', false],
  ['a', false],
  [undefined, false],
]) {
  test(`STORE_UNAVAILABLE alone says nothing; the binding is ${binding ?? 'not readable'}: ${expected}`, async () => {
    assert.equal(await isStorageAbsent(coreWith(binding), 'a', 'STORE_UNAVAILABLE'), expected);
  });
}
