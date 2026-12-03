// Re-confirming or
// re-publishing a review whose selected pages are already live with exactly
// the target bytes is a safe no-op (succeeded, outcome "already-published",
// the live release, no new live commit); a selected page whose live bytes are
// neither those recorded at confirm nor the target's is refused with
// LIVE_CHANGED (never a hidden rollback). Tests (m)–(p), on SeaweedFS.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { A, B, createHarness, skipReason as skip } from './harness.js';

describe('Drupal editor integration: re-confirm of a published version, live changed by another path', { skip }, () => {
  let h;
  before(async () => {
    h = await createHarness();
  });
  after(async () => {
    await h?.close();
  });

  const liveRef = async () => JSON.parse((await h.liveBytes()).toString('utf8'));
  // Live site releases the tests made, by label (for the CLI rollbacks of "another path").
  const releases = new Map();

  test('(m) two tabs on the same target: the second publication is a no-op (already-published), live generation unchanged', async () => {
    const upd = await h.update([A]);
    assert.equal(upd.state, 'preview-ready', JSON.stringify(upd.error));
    const targetId = upd.reviewTarget.targetId;
    // Two tabs confirm the same target (separate keys, separate records).
    const tab1 = await h.confirm(targetId, [A]);
    const tab2 = await h.confirm(targetId, [A]);
    assert.equal(tab1.cmd.state, 'succeeded', JSON.stringify(tab1.cmd.error));
    assert.equal(tab2.cmd.state, 'succeeded', JSON.stringify(tab2.cmd.error));
    assert.notEqual(tab1.record.recordId, tab2.record.recordId);
    const first = await h.publish(tab1.record.recordId, [A]);
    assert.equal(first.state, 'succeeded', JSON.stringify(first.error));
    const before = await h.liveBytes();
    const ref = await liveRef();
    const calls = h.publisherCalls;
    const second = await h.publish(tab2.record.recordId, [A]);
    assert.equal(second.state, 'succeeded', JSON.stringify(second.error));
    assert.equal(h.publisherCalls, calls, 'the publisher never ran: no CAS, no cache refresh');
    assert.equal(second.outcome, 'already-published', JSON.stringify(second));
    assert.equal(second.refresh, null, 'no cache refresh');
    assert.equal(first.outcome, 'published');
    assert.equal(second.liveRelease, ref.site_release);
    assert.equal(second.error, null);
    assert.deepEqual(await h.liveBytes(), before, 'no new live commit');
    assert.equal((await liveRef()).generation, ref.generation);
    // A repeat click after success (a new confirmation of the same, now live, target) is a no-op too.
    const again = await h.confirm(targetId, [A]);
    assert.equal(again.cmd.state, 'succeeded', JSON.stringify(again.cmd.error));
    const third = await h.publish(again.record.recordId, [A]);
    assert.equal(third.outcome, 'already-published');
    assert.equal(h.publisherCalls, calls);
    assert.equal(third.liveRelease, ref.site_release);
    assert.deepEqual(await h.liveBytes(), before);
  });

  test('(n) live changed by another path between confirm and publish (CLI rollback) → LIVE_CHANGED naming the page, live unchanged', async () => {
    // Live: A v1 (from (m)). Publish A v2, then review A v3 (the record holds live = v2).
    const v1Release = (await liveRef()).site_release;
    await h.save(A.uuid, { title: 'Article A v2' });
    const r2 = await h.reviewed([A]);
    assert.equal((await h.publish(r2.record.recordId, [A])).state, 'succeeded');
    releases.set('A v2', (await liveRef()).site_release);
    await h.save(A.uuid, { title: 'Article A v3' });
    const r3 = await h.reviewed([A]);
    assert.equal(await h.cliRollback(v1Release), 0); // someone rolls live back to v1 by another path
    const rolledBack = await h.liveBytes();
    const calls = h.publisherCalls;
    const result = await h.publish(r3.record.recordId, [A]);
    assert.equal(result.state, 'failed', JSON.stringify(result));
    assert.equal(result.error.code, 'LIVE_CHANGED', JSON.stringify(result.error));
    assert.equal(h.publisherCalls, calls, 'refused before the publisher ran');
    assert.match(result.error.message, /\/articles\/a/);
    assert.deepEqual(await h.liveBytes(), rolledBack, 'the rollback stays: nothing was published');
  });

  test('(o) the same change made after the publish-start check, right before the publisher reads live → caught by the precommit check (LIVE_CHANGED)', async () => {
    // Live is the rollback to A v1. Review A v4 (record: live = v1), then let another path publish
    // a different version of A (rollback to the A v2 release) inside the publish, before the CAS.
    const entries = await h.liveEntries();
    assert.ok(entries.entries['/articles/a']);
    await h.save(A.uuid, { title: 'Article A v4' });
    const r4 = await h.reviewed([A]);
    const v2 = releases.get('A v2');
    assert.ok(v2);
    let changed = null;
    h.beforePublisher = async () => {
      assert.equal(await h.cliRollback(v2), 0);
      changed = await h.liveBytes();
    };
    const result = await h.publish(r4.record.recordId, [A]);
    assert.ok(changed, 'the other path ran inside the publication');
    assert.equal(result.state, 'precommit-rejected', JSON.stringify(result));
    assert.equal(result.error.code, 'LIVE_CHANGED', JSON.stringify(result.error));
    assert.match(result.error.message, /\/articles\/a/);
    assert.deepEqual(await h.liveBytes(), changed, 'live is what the other path made');
  });

  test('(p) related pages follow the same rules: no-op when already live, LIVE_CHANGED naming the related page, mixed case publishes', async () => {
    // Baseline: A and B live at the current content.
    await h.save(A.uuid, { title: 'Article A v5' });
    await h.save(B.uuid, { title: 'Article B v2' });
    const base = await h.reviewed([A, B]);
    assert.equal((await h.publish(base.record.recordId, [A, B])).state, 'succeeded');

    // (p1) B requested, A related; two confirmations; the second publication is a no-op.
    await h.save(A.uuid, { title: 'Article A v6' });
    await h.save(B.uuid, { title: 'Article B v3' });
    const upd = await h.update([B]);
    assert.equal(upd.state, 'preview-ready', JSON.stringify(upd.error));
    const relatedA = upd.reviewTarget.related.find((r) => r.path === '/articles/a');
    assert.ok(relatedA?.proof, JSON.stringify(upd.reviewTarget.related));
    const tab1 = await h.confirm(upd.reviewTarget.targetId, [B], [relatedA.pageId]);
    const tab2 = await h.confirm(upd.reviewTarget.targetId, [B], [relatedA.pageId]);
    assert.equal(tab1.cmd.state, 'succeeded', JSON.stringify(tab1.cmd.error));
    assert.equal(tab2.cmd.state, 'succeeded', JSON.stringify(tab2.cmd.error));
    assert.equal((await h.publish(tab1.record.recordId, [B], [relatedA.pageId])).state, 'succeeded');
    const live = await h.liveBytes();
    const second = await h.publish(tab2.record.recordId, [B], [relatedA.pageId]);
    assert.equal(second.state, 'succeeded', JSON.stringify(second.error));
    assert.equal(second.outcome, 'already-published');
    assert.deepEqual(await h.liveBytes(), live);

    // (p2) live of the RELATED page changes by another path while B stays as recorded → LIVE_CHANGED
    // naming /articles/a. Live now: A v6, B v3. Publish A v7 alone, review B v4 with A v8 related
    // (record: A v7, B v3), then roll live back to the A v6/B v3 release.
    const p1Release = (await liveRef()).site_release;
    await h.save(A.uuid, { title: 'Article A v7' });
    const a7 = await h.reviewed([A]);
    assert.equal((await h.publish(a7.record.recordId, [A])).state, 'succeeded');
    await h.save(A.uuid, { title: 'Article A v8' });
    await h.save(B.uuid, { title: 'Article B v4' });
    const upd2 = await h.update([B]);
    assert.equal(upd2.state, 'preview-ready', JSON.stringify(upd2.error));
    const rel2 = upd2.reviewTarget.related.find((r) => r.path === '/articles/a');
    assert.ok(rel2?.proof);
    const conf2 = await h.confirm(upd2.reviewTarget.targetId, [B], [rel2.pageId]);
    assert.equal(conf2.cmd.state, 'succeeded', JSON.stringify(conf2.cmd.error));
    assert.equal(await h.cliRollback(p1Release), 0); // A v6 (neither v7 recorded nor v8 target), B v3 (as recorded)
    const rolled = await h.liveBytes();
    const refused = await h.publish(conf2.record.recordId, [B], [rel2.pageId]);
    assert.equal(refused.error?.code, 'LIVE_CHANGED', JSON.stringify(refused));
    assert.match(refused.error.message, /Page \/articles\/a:/);
    assert.deepEqual(await h.liveBytes(), rolled);

    // (p3) mixed: A already equals its target (published by another review), B still at its recorded state → publishes.
    await h.save(A.uuid, { title: 'Article A v9' });
    await h.save(B.uuid, { title: 'Article B v5' });
    const upd3 = await h.update([B]);
    const rel3 = upd3.reviewTarget.related.find((r) => r.path === '/articles/a');
    assert.ok(rel3?.proof);
    const conf3 = await h.confirm(upd3.reviewTarget.targetId, [B], [rel3.pageId]);
    assert.equal(conf3.cmd.state, 'succeeded', JSON.stringify(conf3.cmd.error));
    // Another path publishes only A from the same preview (the CLI with --expect): A now equals its target.
    assert.equal(await h.cliPublish([rel3.pageId], upd3.reviewTarget.previewRelease), 0);
    const mixed = await h.publish(conf3.record.recordId, [B], [rel3.pageId]);
    assert.equal(mixed.state, 'succeeded', JSON.stringify(mixed.error));
    assert.equal(mixed.outcome, 'published');
    const now = await h.liveEntries();
    const sha = (p) => now.entries[p]?.body?.replace(/^sha256:/, '');
    assert.equal(sha('/articles/b'), upd3.reviewTarget.pages[0].bodySha256);
    assert.equal(sha('/articles/a'), rel3.bodySha256);
  });
});
