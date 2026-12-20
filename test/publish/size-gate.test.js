// The size gate of the release records (src/publish/size-gate.ts): before every commit the site release and the
// content release of the target are measured against the budget. Two cases, tested apart:
// - a site without collections on the release axis: its first operation under the gate is committed with a
//   warning; every later one over the budget is refused before `commit_pending`, so no reference moves;
// - a site with collections on the axis: over the budget is refused at once, its first operation included.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

import { openDatabase } from '../../dist/publish/db.js';
import { createRecordReader } from '../../dist/publish/records.js';
import {
  DEFAULT_MAX_RECORD_BYTES,
  FIRST_GATED_OPERATION,
  gateVerdict,
  recordSizeGate,
} from '../../dist/publish/size-gate.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, dbIn, makeWorkspace, open, questionsPage, setup, writeContent } from './helpers.js';

after(cleanupAll);

/** Smaller than any site release record: every release is over it. */
const TINY_BUDGET = 64;

const refBytes = async (store, channel) => {
  const read = await store.get(`refs/${channel}.json`);
  return read.status === 'ok' ? read.body : null;
};
const casCount = (store, from) =>
  store.log.slice(from).filter(([op, key]) => op === 'putIfMatch' && key.startsWith('refs/')).length;
const statesOf = (publisher, operationId) => publisher.history(operationId).map((row) => row.state);

function assertWarned(result) {
  assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
  assert.equal(result.recordSizeWarning?.code, 'RELEASE_RECORD_TOO_LARGE');
  assert.equal(result.recordSizeWarning.budget, TINY_BUDGET);
  assert.match(result.recordSizeWarning.message, /over the budget of 64 bytes/);
  assert.match(result.recordSizeWarning.message, /the next release over the budget is refused/);
}

async function assertRefused(publisher, store, run) {
  const before = { live: await refBytes(store, 'live'), preview: await refBytes(store, 'preview') };
  const mark = store.log.length;
  const result = await run();
  assert.equal(result.state, 'failed', JSON.stringify(result));
  assert.equal(result.code, 'RELEASE_RECORD_TOO_LARGE');
  assert.match(result.message, /over the budget of 64 bytes .*\(\d+ entries\)\. Nothing was committed\./);
  assert.equal(casCount(store, mark), 0, 'no reference write was sent');
  assert.deepEqual(await refBytes(store, 'live'), before.live, 'refs/live.json is unchanged');
  assert.deepEqual(await refBytes(store, 'preview'), before.preview, 'refs/preview.json is unchanged');
  assert.ok(!statesOf(publisher, result.operationId).includes('commit_pending'), 'refused before commit_pending');
}

test('size gate, no collections: under the budget nothing changes and the first operation is recorded', async () => {
  const { ws, store, publisher, init } = await setup();
  assert.equal(init.recordSizeWarning, undefined);
  await writeContent(ws, 'questions.md', questionsPage('Under the budget.'));
  const published = await publisher.publish({ pages: ['questions'] });
  assert.equal(published.state, 'committed', JSON.stringify(published));
  assert.equal(published.recordSizeWarning, undefined);
  publisher.close();
  const db = openDatabase(dbIn(ws));
  assert.equal(db.getMeta(FIRST_GATED_OPERATION), init.operationId);
  db.close();
  assert.equal(DEFAULT_MAX_RECORD_BYTES, 12 * 1024 * 1024);
});

test('size gate, no collections: the first release warns and commits, every later one is refused', async () => {
  const { ws, store, publisher, init } = await setup({ maxRecordBytes: TINY_BUDGET });
  assertWarned(init);
  assert.ok(await refBytes(store, 'live'), 'the first release is live');
  await writeContent(ws, 'questions.md', questionsPage('Over the budget.'));
  await assertRefused(publisher, store, () => publisher.publish({ pages: ['questions'] }));
  await assertRefused(publisher, store, () => publisher.preview({ pages: ['questions'] }));
  publisher.close();
});

test('size gate, no collections: an upgraded site warns on its first release only', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const first = await open(ws, store);
  assert.ok(['committed', 'done'].includes((await first.init({ requestedBy: 'test' })).state));
  first.close();
  forgetGate(dbIn(ws)); // a state database written before the gate existed
  const upgraded = await open(ws, store, { maxRecordBytes: TINY_BUDGET });
  await writeContent(ws, 'questions.md', questionsPage('First release under the gate.'));
  assertWarned(await upgraded.publish({ pages: ['questions'] }));
  await writeContent(ws, 'questions.md', questionsPage('Second release under the gate.'));
  await assertRefused(upgraded, store, () => upgraded.publish({ pages: ['questions'] }));
  upgraded.close();
});

function forgetGate(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.prepare('DELETE FROM meta WHERE key = ?').run(FIRST_GATED_OPERATION);
  db.close();
}

test('size gate verdicts: a warning only for the first operation of a site without collections on the axis', () => {
  const verdict = (overBudget, collectionsOnAxis, firstGatedOperation) =>
    gateVerdict({ overBudget, collectionsOnAxis, firstGatedOperation });
  assert.equal(verdict(false, false, false), 'pass');
  assert.equal(verdict(false, true, true), 'pass');
  assert.equal(verdict(true, false, true), 'warn');
  assert.equal(verdict(true, false, false), 'refuse');
  assert.equal(verdict(true, true, true), 'refuse');
  assert.equal(verdict(true, true, false), 'refuse');
});

// A target whose records are in the store and were not uploaded by the operation (no upload receipts).
async function storedTarget(store, siteRelease) {
  const crKey = 'content-releases/cr_1.json';
  const entries = { '/a': { path: '/a' }, '/b': { path: '/b' } };
  await store.putCreateOnly(crKey, Buffer.from(JSON.stringify({ schema: 'content-release/1', entries })));
  await store.putCreateOnly('site-releases/sr_1.json', Buffer.from(JSON.stringify(siteRelease)));
  return { site_release: 'sr_1', content_release: 'cr_1', generation: 2 };
}

/** Makes the site release itself larger than the budget. */
const LONG_SITE = 'example-site-'.repeat(8);

const intentOf = (operationId, target) => ({ operation_id: operationId, channel: 'live', target });

async function gateOn(siteRelease) {
  const ws = await makeWorkspace({ content: false, git: false });
  const store = createMemoryStore();
  const target = await storedTarget(store, siteRelease);
  const db = openDatabase(dbIn(ws));
  return { db, target, gate: recordSizeGate({ readStoredRecord: createRecordReader(store), db }, TINY_BUDGET) };
}

test('size gate, collections on the axis: refused at once, the first operation too', async () => {
  const { db, target, gate } = await gateOn({ schema: 'site-release/1', site: LONG_SITE, collections: {} });
  const intent = intentOf('op_first', target);
  await assert.rejects(gate.checkRecordSizes(intent, undefined), (error) => {
    assert.equal(error.code, 'RELEASE_RECORD_TOO_LARGE');
    assert.match(error.message, /site-releases\/sr_1\.json is \d+ bytes.*\(2 entries\)\. Nothing was committed\./);
    return true;
  });
  assert.equal(intent.record_size_warning, undefined);
  await assert.rejects(gate.checkRecordSizes(intentOf('op_later', target), undefined), /Nothing was committed/);
  db.close();
});

test('size gate, the same records without collections: the first operation warns, the next is refused', async () => {
  const { db, target, gate } = await gateOn({ schema: 'site-release/1', site: LONG_SITE });
  const first = intentOf('op_first', target);
  await gate.checkRecordSizes(first, undefined);
  assert.equal(first.record_size_warning.code, 'RELEASE_RECORD_TOO_LARGE');
  assert.equal(first.record_size_warning.entries, 2);
  await gate.checkRecordSizes(first, undefined); // a rebase or retry of the same operation keeps the warning
  assert.equal(first.record_size_warning.code, 'RELEASE_RECORD_TOO_LARGE');
  await assert.rejects(gate.checkRecordSizes(intentOf('op_later', target), undefined), /Nothing was committed/);
  db.close();
});
