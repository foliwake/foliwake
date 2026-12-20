// The size gate of the release records (src/publish/size-gate.ts): before every commit the site release and the
// content release of the target are measured against the budget. Over the budget is always refused before
// `commit_pending`, so no reference moves: on publish, preview, a rebase, a pending migration, and in recovery of
// an intent the gate never measured (fenced, or held when the write is create-only). There is no first-release
// exception (releases contract §4.1).
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

import { DEFAULT_MAX_RECORD_BYTES } from '../../dist/publish/size-gate.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import {
  cleanupAll,
  commitCode,
  dbIn,
  editFile,
  live,
  makeWorkspace,
  open,
  questionsPage,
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
  store.log.slice(from).filter(([op, key]) => op.startsWith('put') && key.startsWith('refs/')).length;
const statesOf = (publisher, operationId) => publisher.history(operationId).map((row) => row.state);
const committed = (result) => ['committed', 'done'].includes(result.state);
const page = (id) => `---\nid: ${id}\npath: /${id}\ntitle: ${id}\n---\n\n# ${id}\n`;

class Crash extends Error {}

function assertRefusal(result, budget = TINY_BUDGET) {
  assert.equal(result.state, 'failed', JSON.stringify(result));
  assert.equal(result.code, 'RELEASE_RECORD_TOO_LARGE');
  const over = new RegExp(`over the configured record budget of ${budget} bytes \\(\\d+ entries\\)\\. Nothing was`);
  assert.match(result.message, over);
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

/** A site initialized under the default budget, reopened under a tiny one. */
async function tinySite() {
  const { ws, store, publisher } = await setup();
  publisher.close();
  return { ws, store, publisher: await open(ws, store, { maxRecordBytes: TINY_BUDGET }) };
}

test('size gate: under the budget nothing changes; site releases carry no new field', async () => {
  const { ws, store, publisher, init } = await setup();
  assert.ok(committed(init));
  await writeContent(ws, 'questions.md', questionsPage('Under the budget.'));
  const published = await publisher.publish({ pages: ['questions'] });
  assert.equal(published.state, 'committed', JSON.stringify(published));
  assert.equal(published.recordSizeWarning, undefined);
  assert.equal('size_gate' in (await live(store)).sr, false);
  assert.equal(DEFAULT_MAX_RECORD_BYTES, 12 * 1024 * 1024);
  publisher.close();
});

test('size gate: over the budget, init, publish and preview are refused; no first-release exception', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const fresh = await open(ws, store, { maxRecordBytes: TINY_BUDGET });
  await assertRefused(fresh, store, () => fresh.init({ requestedBy: 'test' }));
  assert.equal(await refBytes(store, 'live'), null, 'no first release');
  fresh.close();
  const { ws: site, store: siteStore, publisher } = await tinySite();
  await writeContent(site, 'questions.md', questionsPage('Over the budget.'));
  await assertRefused(publisher, siteStore, () => publisher.publish({ pages: ['questions'] }));
  await assertRefused(publisher, siteStore, () => publisher.preview({ pages: ['questions'] }));
  await assertRefused(publisher, siteStore, () => publisher.preview({}));
  publisher.close();
});

/** Content release bytes of live now. */
const liveContentBytes = async (store) =>
  (await store.get(`content-releases/${(await live(store)).sr.content_release}.json`)).body.length;

test('size gate: a rebase that grows the release past the budget is refused before the reference moves', async () => {
  const { ws, store, publisher: racer } = await setup();
  const budget = (await liveContentBytes(store)) + 2048;
  const ids = Array.from({ length: 20 }, (_, i) => `grown-${i}`);
  let raced = false;
  const loser = await open(ws, store, {
    maxRecordBytes: budget,
    dbPath: dbIn(ws, 'loser.sqlite'),
    hooks: {
      beforeCas: async () => {
        if (raced) return;
        raced = true;
        for (const id of ids) await writeContent(ws, `${id}.md`, page(id));
        assert.equal((await racer.publish({ pages: ids })).state, 'committed');
      },
    },
  });
  await writeContent(ws, 'questions.md', questionsPage('Under the budget on the first attempt.'));
  const liveBefore = await refBytes(store, 'live');
  const result = await loser.publish({ pages: ['questions'] });
  assert.ok(raced, 'the other publisher committed first');
  assertRefusal(result, budget);
  assert.ok(statesOf(loser, result.operationId).includes('rebasing'), 'refused on the rebase');
  assert.notDeepEqual(await refBytes(store, 'live'), liveBefore, 'live is the release of the other publisher');
  assert.equal((await live(store)).ref.operation === result.operationId, false);
  racer.close();
  loser.close();
});

/** A live site with prepared code and a migration preview waiting for its commit. */
async function pendingMigration() {
  const { ws, store, publisher } = await setup();
  await editFile(ws, 'styles/styles.css', (text) => `${text}\n/* new code */\n`);
  commitCode(ws, 'new code');
  const code = await publisher.prepareCode({ requestedBy: 'test' });
  assert.equal(code.state, 'done', JSON.stringify(code));
  const migration = await publisher.prepareMigration({ codeRelease: code.codeRelease, requestedBy: 'test' });
  assert.equal(migration.state, 'done', JSON.stringify(migration));
  publisher.close();
  return { ws, store, code: code.codeRelease, preview: migration.siteRelease };
}

test('size gate: a pending migration over the budget is refused: prepare, a selected preview and commit', async () => {
  const { ws, store, code, preview } = await pendingMigration();
  const publisher = await open(ws, store, { maxRecordBytes: TINY_BUDGET });
  await assertRefused(publisher, store, () => publisher.prepareMigration({ codeRelease: code, requestedBy: 'test' }));
  await writeContent(ws, 'questions.md', questionsPage('Edited while the migration waits.'));
  await assertRefused(publisher, store, () => publisher.preview({ pages: ['questions'], requestedBy: 'test' }));
  await assertRefused(publisher, store, () => publisher.commitMigration({ preview, requestedBy: 'test' }));
  publisher.close();
});

/** A crash right before the CAS: the intent stays at commit_pending. */
const crashOnce = () => {
  let armed = true;
  return async () => {
    if (!armed) return;
    armed = false;
    throw new Crash('stopped before the CAS');
  };
};

/** A publish left at commit_pending: its CAS was never sent. */
async function pendingPublish(ws, store) {
  const publisher = await open(ws, store, { hooks: { beforeCas: crashOnce() } });
  await writeContent(ws, 'questions.md', questionsPage('Pending before the CAS.'));
  await assert.rejects(publisher.publish({ pages: ['questions'] }), Crash);
  publisher.close();
}

/** Removes the gate's evidence from every stored intent: an intent the gate never measured. */
function forgetEvidence(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.prepare("UPDATE operations SET intent = json_remove(intent, '$.record_gate')").run();
  db.close();
}

test('size gate, recovery: an intent the gate never measured is measured, refused and fenced', async () => {
  const { ws, store, publisher } = await setup();
  publisher.close();
  await pendingPublish(ws, store);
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

test('size gate, recovery: a create-only first write over the budget is held, not resent', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const first = await open(ws, store, { hooks: { beforeCas: crashOnce() } });
  await assert.rejects(first.init({ requestedBy: 'test' }), Crash);
  first.close();
  forgetEvidence(dbIn(ws));
  const recovering = await open(ws, store, { maxRecordBytes: TINY_BUDGET });
  const [operation] = (await recovering.recover()).operations;
  assert.equal(operation.state, 'commit_unknown', JSON.stringify(operation));
  assert.equal(operation.code, 'RELEASE_RECORD_TOO_LARGE');
  assert.match(operation.message, /not sent again while its records are over the budget/);
  assert.match(operation.message, /The first live reference was not created/);
  assert.doesNotMatch(operation.message, /its code fails/);
  assert.equal(await refBytes(store, 'live'), null, 'no first reference was written');
  recovering.close();
});

test('size gate, recovery: evidence measured under another budget is measured again', async () => {
  const { ws, store, publisher } = await setup();
  publisher.close();
  await pendingPublish(ws, store);
  const recovering = await open(ws, store, { maxRecordBytes: TINY_BUDGET });
  const report = await recovering.recover();
  assertRefusal(report.operations[0]);
  recovering.close();
});

test('size gate, recovery: evidence under the same budget resends the identical write', async () => {
  const { ws, store, publisher } = await setup();
  publisher.close();
  await pendingPublish(ws, store);
  const recovering = await open(ws, store);
  const [operation] = (await recovering.recover()).operations;
  assert.equal(operation.state, 'committed', JSON.stringify(operation));
  assert.equal((await live(store)).ref.operation, operation.operationId);
  recovering.close();
});

/** Sets the budget the stored evidence claims, keeping the sizes it measured. */
function claimBudget(dbPath, budget) {
  const db = new DatabaseSync(dbPath);
  db.prepare("UPDATE operations SET intent = json_set(intent, '$.record_gate.budget', ?)").run(budget);
  db.close();
}

test('size gate, recovery: evidence whose sizes exceed its own budget is measured again', async () => {
  const { ws, store, publisher } = await setup();
  publisher.close();
  await pendingPublish(ws, store);
  claimBudget(dbIn(ws), TINY_BUDGET);
  const recovering = await open(ws, store, { maxRecordBytes: TINY_BUDGET });
  const report = await recovering.recover();
  assertRefusal(report.operations[0]);
  recovering.close();
});

test('size gate, recovery: a first preview over the budget is held, and the message names the preview', async () => {
  const { ws, store, publisher } = await setup();
  publisher.close();
  const stopped = await open(ws, store, { hooks: { beforeCas: crashOnce() } });
  await assert.rejects(stopped.preview({}), Crash);
  stopped.close();
  forgetEvidence(dbIn(ws));
  const recovering = await open(ws, store, { maxRecordBytes: TINY_BUDGET });
  const [operation] = (await recovering.recover()).operations;
  assert.equal(operation.state, 'commit_unknown', JSON.stringify(operation));
  assert.equal(operation.code, 'RELEASE_RECORD_TOO_LARGE');
  assert.match(operation.message, /The first preview reference was not created/);
  assert.equal(await refBytes(store, 'preview'), null, 'no first preview reference was written');
  recovering.close();
});
