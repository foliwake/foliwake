// The size gate of the release records (src/publish/size-gate.ts): before every commit the site release and the
// content release of the target are measured against the budget. Two cases, tested apart:
// - a site without collections on the release axis: while no release it builds on carries the gate's stamp, its
//   release is committed with a warning; once a stamped release is the base, over the budget is refused before
//   `commit_pending`, so no reference moves. The stamp is in the store, so every publisher of the site sees it;
// - a site with collections on the axis: over the budget is refused at once.
// Recovery measures again when the intent has no evidence (an intent from before the gate) or another budget.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

import { recordSizeWarningsOf } from '../../dist/core/operations/engine-recovery.js';
import { openDatabase } from '../../dist/publish/db.js';
import { createRecordReader, newSiteReleaseId } from '../../dist/publish/records.js';
import { DEFAULT_MAX_RECORD_BYTES, gateVerdict, recordSizeGate } from '../../dist/publish/size-gate.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import {
  cleanupAll,
  dbIn,
  helpPage,
  live,
  makeWorkspace,
  open,
  questionsPage,
  readJson,
  setup,
  writeContent,
} from './helpers.js';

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
const committed = (result) => ['committed', 'done'].includes(result.state);

class Crash extends Error {}

function assertWarned(result) {
  assert.ok(committed(result), JSON.stringify(result));
  assert.equal(result.recordSizeWarning?.code, 'RELEASE_RECORD_TOO_LARGE');
  assert.equal(result.recordSizeWarning.budget, TINY_BUDGET);
  assert.match(result.recordSizeWarning.message, /over the configured record budget of 64 bytes/);
  assert.match(result.recordSizeWarning.message, /the next release over the budget is refused/);
}

function assertRefusal(result) {
  assert.equal(result.state, 'failed', JSON.stringify(result));
  assert.equal(result.code, 'RELEASE_RECORD_TOO_LARGE');
  assert.match(result.message, /over the configured record budget of 64 bytes \(\d+ entries\)\. Nothing was committed/);
  assert.equal(result.recordSizeWarning, undefined);
}

async function assertRefused(publisher, store, run) {
  const before = { live: await refBytes(store, 'live'), preview: await refBytes(store, 'preview') };
  const mark = store.log.length;
  const result = await run();
  assertRefusal(result);
  assert.equal(casCount(store, mark), 0, 'no reference write was sent');
  assert.deepEqual(await refBytes(store, 'live'), before.live, 'refs/live.json is unchanged');
  assert.deepEqual(await refBytes(store, 'preview'), before.preview, 'refs/preview.json is unchanged');
  assert.ok(!statesOf(publisher, result.operationId).includes('commit_pending'), 'refused before commit_pending');
}

/** A site whose live release was written before the gate: live points at a copy without the stamp. */
async function releaseBeforeTheGate(store) {
  const { ref, sr } = await live(store);
  const { size_gate: _stamp, ...unstamped } = sr;
  const id = newSiteReleaseId();
  await store.putCreateOnly(`site-releases/${id}.json`, Buffer.from(JSON.stringify(unstamped)));
  const { token } = await store.get('refs/live.json');
  const moved = Buffer.from(JSON.stringify({ ...ref, site_release: id }));
  assert.equal((await store.putIfMatch('refs/live.json', moved, token)).status, 'ok');
}

/** An initialized site whose live release predates the gate. */
async function upgradedSite() {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const first = await open(ws, store);
  assert.ok(committed(await first.init({ requestedBy: 'test' })));
  first.close();
  await releaseBeforeTheGate(store);
  return { ws, store };
}

test('size gate, no collections: under the budget nothing changes, and every release carries the stamp', async () => {
  const { ws, store, publisher, init } = await setup();
  assert.equal(init.recordSizeWarning, undefined);
  await writeContent(ws, 'questions.md', questionsPage('Under the budget.'));
  const published = await publisher.publish({ pages: ['questions'] });
  assert.equal(published.state, 'committed', JSON.stringify(published));
  assert.equal(published.recordSizeWarning, undefined);
  assert.equal((await live(store)).sr.size_gate, 1);
  const previewed = await publisher.preview({});
  const previewSr = await readJson(store, `preview/site-releases/${previewed.siteRelease}.json`);
  assert.equal(previewSr.size_gate, 1);
  assert.equal(DEFAULT_MAX_RECORD_BYTES, 12 * 1024 * 1024);
  publisher.close();
});

test('size gate, no collections: the first release warns, later ones on live and preview are refused', async () => {
  const { ws, store, publisher, init } = await setup({ maxRecordBytes: TINY_BUDGET });
  assertWarned(init);
  assert.ok(await refBytes(store, 'live'), 'the first release is live');
  await writeContent(ws, 'questions.md', questionsPage('Over the budget.'));
  await assertRefused(publisher, store, () => publisher.publish({ pages: ['questions'] }));
  await assertRefused(publisher, store, () => publisher.preview({ pages: ['questions'] }));
  publisher.close();
});

test('size gate, no collections: an upgraded site warns on its first release only', async () => {
  const { ws, store } = await upgradedSite();
  const upgraded = await open(ws, store, { maxRecordBytes: TINY_BUDGET });
  await writeContent(ws, 'questions.md', questionsPage('First release under the gate.'));
  assertWarned(await upgraded.publish({ pages: ['questions'] }));
  await writeContent(ws, 'questions.md', questionsPage('Second release under the gate.'));
  await assertRefused(upgraded, store, () => upgraded.publish({ pages: ['questions'] }));
  upgraded.close();
});

test('size gate: a publisher with another state database gets no second exception', async () => {
  const { ws, store } = await upgradedSite();
  const first = await open(ws, store, { maxRecordBytes: TINY_BUDGET });
  await writeContent(ws, 'questions.md', questionsPage('Warned once.'));
  assertWarned(await first.publish({ pages: ['questions'] }));
  first.close();
  const other = await open(ws, store, { maxRecordBytes: TINY_BUDGET, dbPath: dbIn(ws, 'other.sqlite') });
  await writeContent(ws, 'questions.md', questionsPage('Not warned again.'));
  await assertRefused(other, store, () => other.publish({ pages: ['questions'] }));
  other.close();
});

test('size gate: a rebase onto a release written under the gate is judged again and refused', async () => {
  const { ws, store } = await upgradedSite();
  const racer = await open(ws, store, { maxRecordBytes: TINY_BUDGET, dbPath: dbIn(ws, 'racer.sqlite') });
  let raced = false;
  const loser = await open(ws, store, {
    maxRecordBytes: TINY_BUDGET,
    hooks: {
      beforeCas: async () => {
        if (raced) return;
        raced = true;
        assertWarned(await racer.publish({ pages: ['help'] }));
      },
    },
  });
  await writeContent(ws, 'questions.md', questionsPage('Prepared on the old release.'));
  await writeContent(ws, 'help.md', helpPage('Published first by the other publisher.'));
  const result = await loser.publish({ pages: ['questions'] });
  assert.ok(raced, 'the other publisher committed first');
  assertRefusal(result);
  assert.ok(statesOf(loser, result.operationId).includes('rebasing'), 'the loser rebased');
  racer.close();
  loser.close();
});

test('size gate: a warned operation that then fails returns no warning', async () => {
  const { ws, store } = await upgradedSite();
  const publisher = await open(ws, store, { maxRecordBytes: TINY_BUDGET });
  await writeContent(ws, 'questions.md', questionsPage('Rejected after the gate.'));
  const reject = () => {
    throw new Error('rejected by the check');
  };
  const result = await publisher.publish({ pages: ['questions'], precommit: reject });
  assert.equal(result.state, 'failed', JSON.stringify(result));
  assert.equal(result.code, 'PUBLISH_PRECOMMIT_REJECTED');
  assert.equal(result.recordSizeWarning, undefined);
  publisher.close();
});

/** A publish left at commit_pending: its CAS was never sent. */
async function pendingPublish(ws, store, options) {
  let armed = true;
  const crash = async () => {
    if (!armed) return;
    armed = false;
    throw new Crash('stopped before the CAS');
  };
  const publisher = await open(ws, store, { ...options, hooks: { beforeCas: crash } });
  await writeContent(ws, 'questions.md', questionsPage('Pending before the CAS.'));
  await assert.rejects(publisher.publish({ pages: ['questions'] }), Crash);
  publisher.close();
}

/** Removes the gate's evidence from every stored intent, as on intents written before the gate. */
function forgetEvidence(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.prepare("UPDATE operations SET intent = json_remove(intent, '$.record_gate')").run();
  db.close();
}

test('size gate, recovery across an upgrade: an intent from before the gate is measured, then refused', async () => {
  const { ws, store } = await setup();
  await pendingPublish(ws, store, {});
  forgetEvidence(dbIn(ws));
  const before = await live(store);
  const recovering = await open(ws, store, { maxRecordBytes: TINY_BUDGET });
  const report = await recovering.recover();
  assert.equal(report.operations.length, 1);
  assertRefusal(report.operations[0]);
  const after = await live(store);
  assert.equal(after.ref.site_release, before.ref.site_release, 'live is the release it was');
  assert.equal(after.ref.generation, before.ref.generation);
  assert.equal(after.ref.fenced_by, report.operations[0].operationId, 'the first write is fenced off');
  recovering.close();
});

test('size gate, recovery: evidence measured under another budget is measured again', async () => {
  const { ws, store } = await setup();
  await pendingPublish(ws, store, {});
  const recovering = await open(ws, store, { maxRecordBytes: TINY_BUDGET });
  const report = await recovering.recover();
  assertRefusal(report.operations[0]);
  recovering.close();
});

test('size gate, recovery: a warned release committed by recovery keeps its warning up to core', async () => {
  const { ws, store } = await upgradedSite();
  await pendingPublish(ws, store, { maxRecordBytes: TINY_BUDGET });
  const recovering = await open(ws, store, { maxRecordBytes: TINY_BUDGET });
  const report = await recovering.recover();
  const [operation] = report.operations;
  assertWarned(operation);
  const forwarded = recordSizeWarningsOf(report.operations, (text) => text.replace(/\d+ entries/, 'N entries'));
  assert.deepEqual(
    forwarded.map(({ operationId, code }) => [operationId, code]),
    [[operation.operationId, 'RELEASE_RECORD_TOO_LARGE']],
  );
  assert.match(forwarded[0].message, /\(N entries\)/, 'the message is scrubbed');
  recovering.close();
});

test('size gate verdicts: a warning only before the gate, on a site without collections on the axis', () => {
  const verdict = (overBudget, collectionsOnAxis, beforeTheGate) =>
    gateVerdict({ overBudget, collectionsOnAxis, beforeTheGate });
  assert.equal(verdict(false, false, false), 'pass');
  assert.equal(verdict(false, true, true), 'pass');
  assert.equal(verdict(true, false, true), 'warn');
  assert.equal(verdict(true, false, false), 'refuse');
  assert.equal(verdict(true, true, true), 'refuse');
  assert.equal(verdict(true, true, false), 'refuse');
});

/** Makes the site release itself larger than the budget. */
const LONG_SITE = 'example-site-'.repeat(8);

// A target and its base in the store, not uploaded by the operation (no upload receipts).
async function storedTarget(store, siteRelease) {
  const entries = { '/a': { path: '/a' }, '/b': { path: '/b' } };
  const contentRelease = { schema: 'content-release/1', entries };
  await store.putCreateOnly('content-releases/cr_1.json', Buffer.from(JSON.stringify(contentRelease)));
  await store.putCreateOnly('site-releases/sr_0.json', Buffer.from(JSON.stringify({ schema: 'site-release/1' })));
  await store.putCreateOnly('site-releases/sr_1.json', Buffer.from(JSON.stringify(siteRelease)));
  return { site_release: 'sr_1', content_release: 'cr_1', generation: 2 };
}

const intentOf = (operationId, target) => ({
  operation_id: operationId,
  channel: 'live',
  base: { generation: 1, site_release: 'sr_0', ref_token: 't' },
  target,
});

async function gateOn(siteRelease) {
  const ws = await makeWorkspace({ content: false, git: false });
  const store = createMemoryStore();
  const target = await storedTarget(store, siteRelease);
  const db = openDatabase(dbIn(ws));
  return { db, target, gate: recordSizeGate({ readStoredRecord: createRecordReader(store), db }, TINY_BUDGET) };
}

test('size gate, collections on the axis: refused at once, before the gate too', async () => {
  const { db, target, gate } = await gateOn({ schema: 'site-release/1', site: LONG_SITE, collections: {} });
  const intent = intentOf('op_first', target);
  await assert.rejects(gate.checkRecordSizes(intent, undefined), (error) => {
    assert.equal(error.code, 'RELEASE_RECORD_TOO_LARGE');
    assert.match(error.message, /site-releases\/sr_1\.json is \d+ bytes.*\(2 entries\)\. .*Nothing was committed\./);
    return true;
  });
  assert.equal(intent.record_size_warning, undefined);
  assert.equal(intent.record_gate, undefined, 'no evidence is kept for a refusal');
  db.close();
});

test('size gate, the same records without collections: a warning before the gate, with the evidence', async () => {
  const { db, target, gate } = await gateOn({ schema: 'site-release/1', site: LONG_SITE });
  const intent = intentOf('op_first', target);
  await gate.checkRecordSizes(intent, undefined);
  assert.equal(intent.record_size_warning.code, 'RELEASE_RECORD_TOO_LARGE');
  assert.equal(intent.record_size_warning.entries, 2);
  assert.equal(intent.record_gate.budget, TINY_BUDGET);
  assert.deepEqual(
    intent.record_gate.records.map(({ key }) => key),
    ['site-releases/sr_1.json', 'content-releases/cr_1.json'],
  );
  assert.equal(await gate.recoveryRefusal(intent), null, 'the evidence holds for recovery');
  db.close();
});
