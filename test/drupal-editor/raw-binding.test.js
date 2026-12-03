// Drupal can save an article
// WITHOUT a new revision ("Create new revision" unchecked), so the vid stays.
// An edit A→B→A of the title, body, body format or a media alt text during the
// sync then kept the vid, the alias, the links and the media bytes: the
// binding passed and the target held B under an A proof. The proof's v2 raw
// values (title/body sha256, body format, changed, per media file UUID + raw
// alt) are now bound to what the connector recorded for the item (`observed`).
// Tests (q)–(t) plus the fail-closed cases, on SeaweedFS (harness.js).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { A, createHarness, skipReason as skip } from './harness.js';

describe('Drupal editor integration: raw values edited without a new revision are bound to the snapshot', { skip }, () => {
  let h;
  before(async () => {
    h = await createHarness();
    // Live A first, so the list and A have a baseline.
    const r = await h.reviewed([A]);
    assert.equal((await h.publish(r.record.recordId, [A])).state, 'succeeded');
  });
  after(async () => {
    await h?.close();
  });

  const FIELDS = {
    title: () => ({ title: 'Article A — edited in place' }),
    body: () => ({ body: 'Body A, edited in place.' }),
    format: () => ({ format: 'restricted_html' }),
    alt: () => {
      const image = h.drupal.get(A.uuid).image;
      return { image: { file: image.file, bytes: image.bytes, alt: 'Road, edited in place' } };
    },
  };
  const attempts = (cmd) => cmd.events.filter((e) => /^sync drupal \(attempt \d\)$/.test(e.stage ?? '')).length;
  const previewHtml = async (result) => (await h.previewBlob(result.reviewTarget.pages[0].bodySha256)).toString('utf8');
  const assertNoTarget = (result) => {
    assert.equal(result.state, 'failed', `expected a refusal, got ${result.state} (target ${result.reviewTarget?.targetId})`);
    assert.equal(result.error.code, 'SOURCE_CHANGED_DURING_UPDATE', JSON.stringify(result.error));
    assert.equal(result.reviewTarget, null);
  };

  // (i) A→B during the read, and it stays B: the connector acquires B (vid unchanged, `changed` unchanged:
  // the same second), while the proof Drupal answers at P1 and P2 still says A (a freshness answer that
  // does not reflect the in-place save). P1 = P2 and every v1 binding (vid, alias, links, media bytes)
  // pass; only the comparison with what the connector recorded at read time can refuse it.
  // (ii) A→B→A during the read: the first sync acquires B, the article is back at A before P2; the
  // update must not keep B: it retries, and the target holds A.
  for (const [field, change] of Object.entries(FIELDS)) {
    test(`(i) ${field}: changed without a new revision during the read and stays B, the proof says A → SOURCE_CHANGED_DURING_UPDATE, no target`, async () => {
      const vid = h.drupal.get(A.uuid).vid;
      await h.writeConnector((uuid) => (uuid === A.uuid ? change() : {}));
      let result;
      try {
        result = await h.update([A]);
      } finally {
        await h.writeConnector();
      }
      assert.equal(h.drupal.get(A.uuid).vid, vid, 'no new revision');
      assertNoTarget(result);
      assert.match(result.error.message, new RegExp(field === 'alt' ? 'media' : field === 'format' ? 'format' : field));
    });

    test(`(ii) ${field}: A→B→A without a new revision during the read → the B read is never kept (retry; the target holds A)`, async () => {
      const before = await h.update([A]);
      assert.equal(before.state, 'preview-ready', JSON.stringify(before.error));
      const aHtml = await previewHtml(before);
      await h.writeConnector((uuid) => (uuid === A.uuid ? change() : {})); // B, acquired by the first sync
      let seen = 0;
      h.fresh.onRequest = async (id) => {
        if (id !== A.uuid) return;
        seen += 1;
        if (seen === 2) await h.writeConnector(); // back to A before P2 of the first attempt
      };
      let result;
      try {
        result = await h.update([A]);
      } finally {
        h.fresh.onRequest = null;
        await h.writeConnector();
      }
      assert.equal(result.state, 'preview-ready', JSON.stringify(result.error));
      assert.equal(attempts(result), 2, 'the B read was refused and the sync ran again');
      assert.equal(await previewHtml(result), aHtml, 'the target holds the A bytes');
    });
  }

  test('(i) guard: a save without a new revision during the read that Drupal does report (P2 = B) → retried, the target holds B under the B proof', async () => {
    const a = h.drupal.get(A.uuid);
    const original = a.title;
    let seen = 0;
    h.fresh.onRequest = async (id) => {
      if (id !== A.uuid) return;
      seen += 1;
      if (seen === 1) await h.saveInPlace(A.uuid, { title: 'Article A, saved in place during the read' }, { sameSecond: true });
    };
    let result;
    try {
      result = await h.update([A]);
    } finally {
      h.fresh.onRequest = null;
    }
    assert.equal(result.state, 'preview-ready', JSON.stringify(result.error));
    assert.match(await previewHtml(result), /saved in place during the read/);
    await h.saveInPlace(A.uuid, { title: original }, { sameSecond: true });
  });

  test('a save without a new revision BEFORE the update (Drupal and the sync agree) is previewed normally; `changed` alone also binds', async () => {
    await h.saveInPlace(A.uuid, { title: 'Article A, saved in place' });
    const ok = await h.update([A]);
    assert.equal(ok.state, 'preview-ready', JSON.stringify(ok.error));
    // The sync read an older `changed` than Drupal reports now (same title/body): refused too.
    await h.writeConnector((uuid) => (uuid === A.uuid ? { changed: h.drupal.get(A.uuid).changed - 1 } : {}));
    try {
      const stale = await h.update([A]);
      assert.equal(stale.error?.code, 'SOURCE_CHANGED_DURING_UPDATE', JSON.stringify(stale));
    } finally {
      await h.writeConnector();
    }
  });

  test('fail closed: a v1 proof (no raw-value hashes) or a connector that recorded none → CANNOT_VERIFY', async () => {
    h.fresh.v1 = true;
    try {
      const old = await h.update([A]);
      assert.equal(old.state, 'failed');
      assert.equal(old.error.code, 'CANNOT_VERIFY', JSON.stringify(old.error));
      assert.match(old.error.message, /raw-value hashes/);
    } finally {
      h.fresh.v1 = false;
    }
    h.connectorNoObserved = true;
    await h.writeConnector();
    try {
      const none = await h.update([A]);
      assert.equal(none.error?.code, 'CANNOT_VERIFY', JSON.stringify(none));
      assert.match(none.error.message, /connector recorded no raw-value hashes/);
    } finally {
      h.connectorNoObserved = false;
      await h.writeConnector();
    }
  });

  test('list page: a member title edited in place during the sync leaves the list unverifiable (not selectable), the article is refused', async () => {
    // B (not requested) edited in place A→B→A: the requested article A is fine, the list page shows B's title.
    const B = [...h.drupal.values()].find((a) => a.uuid !== A.uuid);
    await h.writeConnector((uuid) => (uuid === B.uuid ? { body: 'Body B, edited in place.' } : {}));
    let upd;
    try {
      upd = await h.update([A]);
    } finally {
      await h.writeConnector();
    }
    assert.equal(upd.state, 'preview-ready', JSON.stringify(upd.error));
    const list = upd.reviewTarget.related.find((r) => r.reason === 'list');
    assert.ok(list, JSON.stringify(upd.reviewTarget.related));
    assert.equal(list.selectable, false, 'the list page holding B under an A proof is never selectable');
    assert.match(list.notVerifiable ?? '', /summary|title|alt/);
  });
});
