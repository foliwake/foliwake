// AC4: "Superseded retries cannot undo rollback."
// Releases contract §3.5, §6.5, §6.6, §6.8. An operation stops with its CAS
// outcome unknown to SQLite (commit_pending after a crash, or commit_unknown
// after an ambiguous CAS whose read-back also failed); a full rollback then
// commits; then recover() runs.
//   - CAS NOT applied: recovery must never resend the identical CAS over the
//     rollback (its If-Match token is stale) and must not rebase across the
//     rollback barrier → `superseded`; live stays at the rollback release.
//   - CAS applied: recovery proves the commit from the parent chain → the op is
//     reported committed (superseded); no second CAS; the rollback stays live.
// The crashed publisher is closed before another publisher opens the same
// SQLite path (sequential open/close), so these tests stay valid with a
// per-state-directory publisher lock.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, helpPage, live, makeWorkspace, open, questionsPage, writeContent } from './helpers.js';

after(cleanupAll);

class Crash extends Error {}

const casCount = (store, from = 0) => store.log.slice(from).filter(([op, key]) => op === 'putIfMatch' && key === 'refs/live.json').length;

/**
 * Initialized site with home+help live (gen 2), then an interrupted publish of
 * `questions`. `mode`:
 *   crash-before-cas      — process dies at commit_pending; no CAS sent
 *   unknown-not-applied   — CAS fails before applying (ambiguous), read-back fails → commit_unknown
 *   crash-after-cas       — CAS applied; process dies before the SQLite write (commit_pending)
 *   unknown-applied       — CAS applied, response lost, read-back fails → commit_unknown
 */
async function interrupted(mode) {
  const store = createMemoryStore();
  const ws = await makeWorkspace();
  let armed = false;
  const hooks = {
    beforeCas: async () => {
      if (!armed) return;
      if (mode === 'crash-before-cas') {
        armed = false;
        throw new Crash('crash at commit_pending, before the CAS');
      }
      if (mode === 'unknown-not-applied' || mode === 'unknown-applied') {
        armed = false;
        store.injectFault({ op: 'putIfMatch', key: 'refs/live.json', when: mode === 'unknown-applied' ? 'after' : 'before', kind: 'ambiguous' });
        store.injectFault({ op: 'get', key: 'refs/live.json', when: 'before', kind: 'unavailable' });
      }
    },
    afterCas: async () => {
      if (armed && mode === 'crash-after-cas') {
        armed = false;
        throw new Crash('crash after the CAS, before SQLite');
      }
    },
  };
  const publisher = await open(ws, store, { hooks });
  const init = await publisher.init({});
  const initSr = (await live(store)).ref.site_release;
  await writeContent(ws, 'help.md', helpPage('Help version one.'));
  const help = await publisher.publish({ pages: ['home', 'help'] });
  assert.equal(help.state, 'committed', JSON.stringify(help));

  await writeContent(ws, 'questions.md', questionsPage('Interrupted answer.'));
  armed = true;
  const casMark = store.log.length;
  let interruptedResult = null;
  if (mode.startsWith('crash')) {
    await assert.rejects(publisher.publish({ pages: ['questions'] }), Crash);
  } else {
    interruptedResult = await publisher.publish({ pages: ['questions'] });
    assert.equal(interruptedResult.state, 'commit_unknown', JSON.stringify(interruptedResult));
    assert.equal(interruptedResult.code, 'PUBLISH_COMMIT_UNKNOWN');
  }
  store.clearFaults();
  const op = (await publisher.status()).operations.find((o) => o.kind === 'content_publish' && o.pages.includes('questions'));
  assert.equal(op.state, mode.startsWith('crash') ? 'commit_pending' : 'commit_unknown');
  publisher.close(); // the worker is gone
  const applied = mode === 'crash-after-cas' || mode === 'unknown-applied';
  assert.equal(casCount(store, casMark), mode === 'crash-before-cas' ? 0 : 1);
  const now = await live(store);
  if (applied) assert.equal(now.ref.operation, op.operation_id, 'the CAS applied');
  else assert.equal(now.ref.site_release, help.siteRelease, 'the CAS did not apply');
  return { store, ws, init, initSr, help, op, applied };
}

async function rollbackThenRecover(s, to) {
  const owner = await open(s.ws, s.store);
  const rb = await owner.rollback({ to, requestedBy: 'owner' });
  assert.equal(rb.state, 'committed', JSON.stringify(rb));
  const rolledBack = await live(s.store);
  assert.equal(rolledBack.sr.operation.kind, 'rollback_full');
  const refBytes = (await s.store.get('refs/live.json')).body;
  const casMark = s.store.log.length;
  const report = await owner.recover();
  const stale = report.operations.find((o) => o.operationId === s.op.operation_id);
  assert.ok(stale, `recover() reports the interrupted operation: ${JSON.stringify(report.operations)}`);
  return { owner, rb, rolledBack, refBytes, casMark, report, stale };
}

for (const mode of ['crash-before-cas', 'unknown-not-applied']) {
  test(`AC4 ${mode}: rollback commits, then recover() → superseded; identical CAS never lands; rollback stays live`, async () => {
    const s = await interrupted(mode);
    const r = await rollbackThenRecover(s, s.initSr);
    assert.equal(r.stale.state, 'superseded', JSON.stringify(r.stale));
    assert.equal(r.stale.code, 'PUBLISH_SUPERSEDED');
    assert.equal(casCount(s.store, r.casMark), 0, 'no CAS of refs/live.json during recovery');
    assert.ok((await s.store.get('refs/live.json')).body.equals(r.refBytes), 'refs/live.json byte-identical after recover');
    const now = await live(s.store);
    assert.equal(now.ref.site_release, r.rb.siteRelease, 'the rollback release stays live');
    assert.deepEqual(now.cr.entries, {}, 'rolled back to the empty init content');
    const status = (await r.owner.status()).operations.find((o) => o.operation_id === s.op.operation_id);
    assert.equal(status.state, 'superseded');
    assert.equal(status.site_release, null);
    assert.equal(status.generation, null);
    // A second recover() changes nothing.
    const again = await r.owner.recover();
    assert.ok(!again.operations.some((o) => o.operationId === s.op.operation_id));
    assert.ok((await s.store.get('refs/live.json')).body.equals(r.refBytes));
    r.owner.close();
  });
}

test('AC4 crash-before-cas, partial rollback target (gen with help live): still superseded, help version from the target stays', async () => {
  const s = await interrupted('crash-before-cas');
  // Move on once more, then roll back to the help release (not the init one).
  const mover = await open(s.ws, s.store);
  await writeContent(s.ws, 'help.md', helpPage('Help version two.'));
  // Publishing help with the stale questions intent open in SQLite: help is disjoint.
  const moved = await mover.publish({ pages: ['help'] });
  assert.equal(moved.state, 'committed');
  mover.close();
  const r = await rollbackThenRecover(s, s.help.siteRelease);
  assert.equal(r.stale.state, 'superseded', JSON.stringify(r.stale));
  assert.equal(casCount(s.store, r.casMark), 0);
  const now = await live(s.store);
  assert.equal(now.ref.site_release, r.rb.siteRelease);
  assert.equal(now.sr.content_release, (await r.owner.status()).live.content_release);
  assert.equal(now.cr.entries['/questions'], undefined, 'the interrupted page never became live');
  const helpBody = (await s.store.get(`blobs/sha256/${now.cr.entries['/help'].body.slice(7)}`)).body.toString();
  assert.match(helpBody, /Help version one/);
  r.owner.close();
});

for (const mode of ['crash-after-cas', 'unknown-applied']) {
  test(`AC4 ${mode}: rollback commits, then recover() → committed (superseded), no second CAS, rollback stays live`, async () => {
    const s = await interrupted(mode);
    const stalePointer = (await live(s.store)).ref;
    const r = await rollbackThenRecover(s, s.initSr);
    assert.equal(r.rolledBack.sr.parent, stalePointer.site_release, 'the rollback is parented on the stale commit');
    assert.ok(['committed', 'done'].includes(r.stale.state), JSON.stringify(r.stale));
    assert.match(r.stale.message ?? '', /superseded/);
    assert.equal(r.stale.generation, stalePointer.generation);
    assert.equal(r.stale.siteRelease, stalePointer.site_release);
    assert.equal(casCount(s.store, r.casMark), 0, 'stale job does not CAS again');
    assert.ok((await s.store.get('refs/live.json')).body.equals(r.refBytes), 'refs/live.json byte-identical after recover');
    const now = await live(s.store);
    assert.equal(now.ref.site_release, r.rb.siteRelease, 'rollback stays live');
    assert.deepEqual(now.cr.entries, {});
    // Its invalidation is still run (idempotent) and the operation reaches done.
    assert.deepEqual(r.owner.invalidations(s.op.operation_id).map((row) => row.phase), ['immediate', 'final']);
    await r.owner.runInvalidations({ wait: true });
    const status = (await r.owner.status()).operations.find((o) => o.operation_id === s.op.operation_id);
    assert.equal(status.state, 'done');
    r.owner.close();
  });
}
