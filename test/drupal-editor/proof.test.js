// (1) The Update proof is bound to
// what the snapshot consumed, so an input that goes A→B→A during the sync is
// caught; (2) related pages are reviewable, carry bodySha256 and a freshness
// proof captured at Update, and are checked like requested pages when ticked.
// Regression tests (a)–(h) of the follow-up spec, on SeaweedFS (harness.js).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { copyFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { A, B, C, OTHER_JPG, ROAD, createHarness, sha, skipReason as skip } from './harness.js';

describe('Drupal editor integration: proof binding and related pages', { skip }, () => {
  let h;
  before(async () => {
    h = await createHarness();
  });
  after(async () => {
    await h?.close();
  });

  // The command must fail and no review target may hold the B input under an A proof.
  async function assertNoTargetFrom(result) {
    assert.equal(result.state, 'failed', `expected a refusal, got ${result.state} (target ${result.reviewTarget?.targetId})`);
    assert.equal(result.error.code, 'SOURCE_CHANGED_DURING_UPDATE', JSON.stringify(result.error));
    assert.equal(result.reviewTarget, null);
  }

  test('(a) file bytes A→B→A during the sync: the sync reads B, Drupal reports A at P1 and P2 → SOURCE_CHANGED_DURING_UPDATE', async () => {
    const bytesFile = path.join(h.upstreamDir, 'road.jpg');
    await copyFile(OTHER_JPG, bytesFile); // what the connector downloads during the sync (B)
    try {
      await assertNoTargetFrom(await h.update([A]));
    } finally {
      await copyFile(ROAD, bytesFile); // back to A
    }
    // Consistent again: the update succeeds and the target holds the A bytes.
    const ok = await h.update([A]);
    assert.equal(ok.state, 'preview-ready', JSON.stringify(ok.error));
    const media = /src="\/media\/([0-9a-f]{64})\.jpg"/.exec((await h.previewBlob(ok.reviewTarget.pages[0].bodySha256)).toString('utf8'))?.[1];
    assert.ok(media);
    const stored = await h.store.get(`preview/media/${media}.jpg`);
    assert.equal(stored.status, 'ok');
  });

  test('(b) alias A→B→A during the sync → SOURCE_CHANGED_DURING_UPDATE', async () => {
    await h.writeConnector((uuid) => (uuid === A.uuid ? { alias: '/articles/a-moved' } : {}));
    try {
      await assertNoTargetFrom(await h.update([A]));
    } finally {
      await h.writeConnector();
    }
  });

  test('(c) a linked node alias A→B→A during the sync → SOURCE_CHANGED_DURING_UPDATE (B links A)', async () => {
    await h.writeConnector((uuid) => (uuid === A.uuid ? { alias: '/articles/a-moved' } : {}));
    try {
      await assertNoTargetFrom(await h.update([B]));
    } finally {
      await h.writeConnector();
    }
  });

  test('(g) the review route serves a related page with its exact bytes; its toolbar marks it as related', async () => {
    const upd = await h.update([A]);
    assert.equal(upd.state, 'preview-ready', JSON.stringify(upd.error));
    const related = upd.reviewTarget.related.find((r) => r.path === '/articles/b');
    assert.ok(related, JSON.stringify(upd.reviewTarget.related));
    assert.match(related.bodySha256, /^[0-9a-f]{64}$/);
    assert.equal(related.selectable, true);
    assert.ok(related.reviewUrl.endsWith(`/review/${upd.reviewTarget.targetId}/articles/b`));
    const res = await h.reviewGet(`/review/${upd.reviewTarget.targetId}/articles/b`);
    assert.equal(res.status, 200);
    const html = await res.text();
    const main = /<main>\n([\s\S]*)\n<\/main>/.exec(html)[1];
    assert.equal(sha(Buffer.from(main, 'utf8')), related.bodySha256, 'exact related bytes');
    const toolbar = /<aside data-foliwake-review-toolbar[\s\S]*?<\/aside>/.exec(html)[0];
    assert.match(toolbar, /Related page — not published unless you select it/);
    assert.match(toolbar, new RegExp(upd.reviewTarget.targetId));
  });

  test('(d) a ticked related article saved again (no sync in between) → publish refused SOURCE_CHANGED naming that page', async () => {
    // W5: a saved A is read by B's (scoped) Update; a page that Update keeps from the previous snapshot is never a verified related page.
    await h.save(A.uuid, { title: `Article A for B's review ${Date.now()}` });
    const upd = await h.update([B]);
    assert.equal(upd.state, 'preview-ready', JSON.stringify(upd.error));
    const relatedA = upd.reviewTarget.related.find((r) => r.path === '/articles/a');
    assert.ok(relatedA?.proof, JSON.stringify(upd.reviewTarget.related));
    const conf = await h.confirm(upd.reviewTarget.targetId, [B], [relatedA.pageId]);
    assert.equal(conf.cmd?.state, 'succeeded', JSON.stringify(conf.cmd?.error ?? conf.json));
    const snapshot = await h.selection();
    const liveBefore = await h.liveBytes();
    await h.save(A.uuid, { title: 'Article A newer' }); // no sync
    const result = await h.publish(conf.record.recordId, [B], [relatedA.pageId]);
    assert.notEqual(result.state, 'succeeded');
    assert.equal(result.error.code, 'SOURCE_CHANGED', JSON.stringify(result.error));
    assert.match(result.error.message, /\/articles\/a/);
    assert.deepEqual(await h.liveBytes(), liveBefore);
    assert.equal(await h.selection(), snapshot, 'no sync ran');
  });

  test('(h) an unticked related page is never published, even when fresh', async () => {
    // W5: a saved A is read by B's (scoped) Update; a page that Update keeps from the previous snapshot is never a verified related page.
    await h.save(A.uuid, { title: `Article A for B's review ${Date.now()}` });
    const upd = await h.update([B]);
    assert.equal(upd.state, 'preview-ready', JSON.stringify(upd.error));
    const relatedA = upd.reviewTarget.related.find((r) => r.path === '/articles/a');
    assert.ok(relatedA?.proof, 'A is related and verifiable (fresh)');
    const conf = await h.confirm(upd.reviewTarget.targetId, [B]);
    assert.equal(conf.cmd?.state, 'succeeded', JSON.stringify(conf.cmd?.error ?? conf.json));
    const result = await h.publish(conf.record.recordId, [B]);
    assert.equal(result.state, 'succeeded', JSON.stringify(result.error));
    const live = await h.liveEntries();
    assert.ok(live.entries['/articles/b']);
    assert.equal(live.entries['/articles/a'], undefined, 'the unticked related page stayed unpublished');
    assert.equal(live.entries['/articles'], undefined, 'the unticked list page stayed unpublished');
  });

  test('(e) a ticked list page whose membership changed in Drupal (an article published) → publish refused', async () => {
    const upd = await h.update([A]);
    assert.equal(upd.state, 'preview-ready', JSON.stringify(upd.error));
    const list = upd.reviewTarget.related.find((r) => r.reason === 'list');
    assert.ok(list?.proof, JSON.stringify(upd.reviewTarget.related));
    assert.equal(list.proof.kind, 'list');
    const conf = await h.confirm(upd.reviewTarget.targetId, [A], [list.pageId]);
    assert.equal(conf.cmd?.state, 'succeeded', JSON.stringify(conf.cmd?.error ?? conf.json));
    const liveBefore = await h.liveBytes();
    h.drupal.set(C.uuid, { uuid: C.uuid, nid: 13, vid: 1, changed: 1000, format: 'basic_html', alias: '/articles/c', title: 'Article C', body: 'Body C.', linkTo: null, image: null, draft: false, eligible: true });
    await h.writeConnector();
    try {
      const result = await h.publish(conf.record.recordId, [A], [list.pageId]);
      assert.notEqual(result.state, 'succeeded');
      assert.equal(result.error.code, 'SOURCE_CHANGED', JSON.stringify(result.error));
      assert.match(result.error.message, /\/articles\b/);
      assert.deepEqual(await h.liveBytes(), liveBefore);
    } finally {
      h.drupal.delete(C.uuid);
      await h.writeConnector();
    }
  });

  test('(f) a related page without a proof cannot be ticked → 400 RELATED_NOT_VERIFIABLE', async () => {
    h.fresh.listDown = true; // the list freshness endpoint gives no proof
    let upd;
    try {
      upd = await h.update([A]);
    } finally {
      h.fresh.listDown = false;
    }
    assert.equal(upd.state, 'preview-ready', JSON.stringify(upd.error));
    const list = upd.reviewTarget.related.find((r) => r.reason === 'list');
    assert.ok(list);
    assert.equal(list.proof, null);
    assert.equal(list.selectable, false);
    const conf = await h.confirm(upd.reviewTarget.targetId, [A]);
    assert.equal(conf.cmd?.state, 'succeeded', JSON.stringify(conf.cmd?.error ?? conf.json));
    const posted = await h.postPublish(conf.record.recordId, [A], [list.pageId]);
    assert.equal(posted.status, 400, posted.text);
    assert.equal(posted.json.error.code, 'RELATED_NOT_VERIFIABLE');
    assert.match(posted.json.error.message, /\/articles/);
    const ticked = await h.confirm(upd.reviewTarget.targetId, [A], [list.pageId]);
    assert.equal(ticked.status, 400);
    assert.equal(ticked.json.error.code, 'RELATED_NOT_VERIFIABLE');
  });
});
