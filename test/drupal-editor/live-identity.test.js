// Regression: the re-confirm / LIVE_CHANGED guard compared only path +
// bodySha256. A live entry is more than its body: page_id, metadata, media and the HTML contract
// (the publisher's entryDigest), and the reviewed version is rendered with one code release. These
// tests make another publisher change only metadata, only the media list, or only the live code.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { A, B, createHarness, skipReason as skip } from './harness.js';

describe('Drupal editor integration: the re-confirm guard compares the full published entry and the code', { skip }, () => {
  let h;
  before(async () => {
    h = await createHarness();
  });
  after(async () => {
    await h?.close();
  });

  // Publish A, then confirm the SAME target again: the record holds live = the target entry.
  async function liveAndReconfirmed(title) {
    await h.save(A.uuid, { title });
    const r = await h.reviewed([A]);
    assert.equal((await h.publish(r.record.recordId, [A])).state, 'succeeded');
    const again = await h.confirm(r.target.targetId, [A]);
    assert.equal(again.cmd.state, 'succeeded', JSON.stringify(again.cmd.error));
    return { target: r.target, record: again.record };
  }

  test('a metadata-only live change (description) by another publisher → LIVE_CHANGED, not already-published; live unchanged', async () => {
    const { record } = await liveAndReconfirmed('Article A meta');
    const other = await h.writeLive((entries) => {
      entries['/articles/a'].metadata.description = 'Description changed by another publisher';
    });
    const live = await h.liveBytes();
    const result = await h.publish(record.recordId, [A]);
    const description = (await h.liveEntries()).entries['/articles/a'].metadata.description;
    const liveAfter = await h.liveBytes();
    await other.restore();
    assert.notEqual(result.outcome, 'already-published', JSON.stringify(result));
    assert.equal(result.state, 'failed', JSON.stringify(result));
    assert.equal(result.error.code, 'LIVE_CHANGED');
    assert.match(result.error.message, /Page \/articles\/a: .*same body, other metadata or media/);
    assert.equal(description, 'Description changed by another publisher');
    assert.deepEqual(liveAfter, live);
  });

  test('unchanged body bytes, changed media eligibility (the live entry lists other media) → LIVE_CHANGED', async () => {
    const { record } = await liveAndReconfirmed('Article A media');
    const other = await h.writeLive((entries) => {
      assert.ok(entries['/articles/a'].media.length > 0);
      entries['/articles/a'].media = [];
    });
    const live = await h.liveBytes();
    const result = await h.publish(record.recordId, [A]);
    const liveAfter = await h.liveBytes();
    await other.restore();
    assert.notEqual(result.outcome, 'already-published', JSON.stringify(result));
    assert.equal(result.error?.code, 'LIVE_CHANGED', JSON.stringify(result));
    assert.deepEqual(liveAfter, live);
  });

  test('mixed selection: A already equals its target, B changed only in metadata on live → LIVE_CHANGED naming B (nothing rewritten)', async () => {
    await h.save(A.uuid, { title: 'Article A mixed base' });
    await h.save(B.uuid, { title: 'Article B mixed base' });
    const base = await h.reviewed([A, B]);
    assert.equal((await h.publish(base.record.recordId, [A, B])).state, 'succeeded');
    await h.save(A.uuid, { title: 'Article A mixed new' });
    await h.save(B.uuid, { title: 'Article B mixed new' });
    const upd = await h.update([A, B]);
    assert.equal(upd.state, 'preview-ready', JSON.stringify(upd.error));
    const conf = await h.confirm(upd.reviewTarget.targetId, [A, B]); // record: A old, B old
    assert.equal(conf.cmd.state, 'succeeded');
    const pageA = upd.reviewTarget.pages.find((p) => p.uuid === A.uuid).pageId;
    assert.equal(await h.cliPublish([pageA], upd.reviewTarget.previewRelease), 0); // A now equals its target
    const other = await h.writeLive((entries) => {
      entries['/articles/b'].metadata.description = 'B described by another publisher';
    });
    const live = await h.liveBytes();
    const result = await h.publish(conf.record.recordId, [A, B]);
    const liveAfter = await h.liveBytes();
    await other.restore();
    assert.equal(result.error?.code, 'LIVE_CHANGED', JSON.stringify(result));
    assert.match(result.error.message, /Page \/articles\/b:/);
    assert.deepEqual(liveAfter, live, 'B keeps the other publisher\'s metadata');
  });

  test('live runs another code release than the target was reviewed with → not already-published: PUBLISH_CODE_CHANGED, live unchanged', async () => {
    const { target, record } = await liveAndReconfirmed('Article A code');
    const code = await h.cliPromoteNewCode('code changed after the review');
    assert.notEqual(code, target.codeRelease);
    const live = await h.liveBytes();
    const calls = h.publisherCalls;
    const result = await h.publish(record.recordId, [A]);
    assert.notEqual(result.outcome, 'already-published', JSON.stringify(result));
    assert.equal(result.state, 'failed', JSON.stringify(result));
    assert.equal(result.error.code, 'PUBLISH_CODE_CHANGED', JSON.stringify(result.error));
    assert.ok(h.publisherCalls > calls, 'the publisher\'s reviewed-code guard decided');
    assert.deepEqual(await h.liveBytes(), live);
  });
});
