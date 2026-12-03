// Scoped update: "Update preview" with a
// scoped source update through the integration worker, on SeaweedFS
// (harness.js; the Drupal-like fixture connector is admitted through the
// TEST-ONLY scoped-plugins seam). The freshness gate is unchanged: P1, the
// sync, P2, and P2 bound to the selected snapshot.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { updateSync } from '../../dist/integration/scoped-update.js';
import { A, B, OTHER_JPG, createHarness, sha, skipReason as skip } from './harness.js';

const lastSync = (h) => h.syncs.at(-1);

describe('W5: Update preview with a scoped source update', { skip }, () => {
  let h;
  before(async () => {
    h = await createHarness({ scoped: true });
  });
  after(async () => {
    await h?.close();
  });

  test('the first Update is a full read (no baseline); the next one is scoped, downloads the requested page images again (media evidence disabled), and keeps B', async () => {
    const first = await h.update([A]);
    assert.equal(first.state, 'preview-ready', JSON.stringify(first.error));
    assert.equal(first.sync.mode, 'full');
    assert.equal(first.sync.fallback.code, 'SCOPED_NO_BASELINE');
    assert.ok(first.events.some((e) => e.stage === 'sync-scope' && /full sync \(SCOPED_NO_BASELINE/.test(e.message ?? '')), JSON.stringify(first.events));

    await h.save(A.uuid, { title: 'Article A v2' });
    const second = await h.update([A]);
    assert.equal(second.state, 'preview-ready', JSON.stringify(second.error));
    assert.equal(second.sync.mode, 'scoped', JSON.stringify(second.sync));
    // Media evidence is disabled: the requested page's image is downloaded again.
    assert.ok(second.sync.media.downloaded >= 1, `the requested image is downloaded (${JSON.stringify(second.sync.media)})`);
    assert.equal(second.sync.media.reusedEvidence, 0);
    const scope = lastSync(h).outcome.scope;
    assert.ok(scope.retained.includes(`${B.uuid}:en`), 'B is retained, not re-read');
    // Requested vs retained, in the scope report and in the command view.
    // The requested page and the requested language's list (bound by bindList) are requested; B is retained.
    const wanted = [`${A.uuid}:en`, 'list:en'].sort();
    assert.deepEqual([...scope.readRequested].sort(), wanted);
    assert.ok(!scope.retained.includes(`${A.uuid}:en`), 'the requested page is never retained');
    assert.deepEqual([...second.sync.requested].sort(), wanted);
    assert.deepEqual([...second.sync.readRequested].sort(), wanted);
    assert.deepEqual(second.sync.retainedIds, [`${B.uuid}:en`]);
    assert.ok(second.events.some((e) => e.stage === 'sync-scope' && /requested 2 \(read 2\).*retained 1 \(kept from the selected snapshot, NOT re-read/.test(e.message ?? '')), JSON.stringify(second.events.filter((e) => e.stage === 'sync-scope')));
    assert.equal(lastSync(h).request.evidence, 0, 'the worker sends no media evidence');
    const html = (await h.previewBlob(second.reviewTarget.pages[0].bodySha256)).toString('utf8');
    assert.match(html, /Article A v2/);
  });

  test('image bytes replaced in place on the requested page: no evidence for the old bytes, the new bytes are downloaded and bound', async () => {
    const a = h.drupal.get(A.uuid);
    // Same file entity, other bytes (the connector reads "other.jpg"; the proof hashes the new bytes).
    await h.save(A.uuid, { image: { ...a.image, bytes: 'other.jpg', sha256: h.otherSha } });
    const result = await h.update([A]);
    assert.equal(result.state, 'preview-ready', JSON.stringify(result.error));
    assert.equal(result.sync.mode, 'scoped');
    assert.ok(result.sync.media.downloaded >= 1, JSON.stringify(result.sync.media));
    const stored = await readFile(path.join(h.site.stateDir, 'sources', 'drupal', 'snapshots', await h.selection(), 'files', 'media', `${a.image.file}.jpg`));
    assert.equal(sha(stored), sha(await readFile(OTHER_JPG)));
  });

  test('a same-revision edit of a NON-requested page is retained, reported retained, not verifiable for publication, and picked up when that page is updated', async () => {
    // B saved without a new revision in the same second: its coarse revision does not move.
    await h.saveInPlace(B.uuid, { title: 'Article B, edited in place' }, { sameSecond: true });
    await h.save(A.uuid, { body: 'Body A two.' });
    const result = await h.update([A]);
    assert.equal(result.state, 'preview-ready', JSON.stringify(result.error));
    assert.equal(result.sync.mode, 'scoped');
    assert.ok(lastSync(h).outcome.scope.retained.includes(`${B.uuid}:en`), 'B is reported retained');
    assert.deepEqual([...result.sync.readRequested].sort(), [`${A.uuid}:en`, 'list:en'].sort());
    assert.ok(result.sync.retainedIds.includes(`${B.uuid}:en`));
    const related = result.reviewTarget.related.find((r) => r.nativeId === `${B.uuid}:en`);
    assert.ok(related, 'B differs from live, so it is shown as related');
    assert.equal(related.selectable, false, 'it was not re-read by this Update: never a verified related page');
    assert.equal(related.proof, null);
    assert.match(related.notVerifiable, /did not read it again/);
    // Publishing it from this review is refused.
    const conf = await h.confirm(result.reviewTarget.targetId, [A], [related.pageId]);
    assert.ok(conf.status !== 202 || conf.cmd?.state !== 'succeeded', JSON.stringify(conf.json ?? conf.cmd));
    // Updating B itself reads it.
    const own = await h.update([B]);
    assert.equal(own.state, 'preview-ready', JSON.stringify(own.error));
    const html = (await h.previewBlob(own.reviewTarget.pages[0].bodySha256)).toString('utf8');
    assert.match(html, /Article B, edited in place/);
  });

  test('a baseline without an acquisition record falls back to a full read and records one', async () => {
    const dir = path.join(h.site.stateDir, 'sources', 'drupal', 'snapshots', await h.selection());
    const record = path.join(dir, 'acquisition.json');
    const saved = await readFile(record);
    await writeFile(record, '{"broken":');
    try {
      await h.save(A.uuid, { title: 'Article A v3' });
      const result = await h.update([A]);
      assert.equal(result.state, 'preview-ready', JSON.stringify(result.error));
      assert.equal(result.sync.mode, 'full');
      assert.equal(result.sync.fallback.code, 'SCOPED_BASELINE_NO_RECORD');
    } finally {
      void saved;
    }
    await h.save(A.uuid, { title: 'Article A v4' });
    const next = await h.update([A]);
    assert.equal(next.sync.mode, 'scoped', JSON.stringify(next.sync));
  });
});

describe('scoped update: media evidence disabled: the requested media are read in the sync and proven by P2 + binding', { skip }, () => {
  let h;
  before(async () => {
    h = await createHarness({ scoped: true });
    assert.equal((await h.update([A])).state, 'preview-ready'); // baseline (full)
  });
  after(async () => {
    await h?.close();
  });
  const attempts = (cmd) => cmd.events.filter((e) => /^sync drupal \(attempt \d\)$/.test(e.stage ?? '')).length;
  const storedLead = async () => sha(await readFile(path.join(h.site.stateDir, 'sources', 'drupal', 'snapshots', await h.selection(), 'files', 'media', `${h.drupal.get(A.uuid).image.file}.jpg`)));
  const setBytes = async (bytes, digest) => {
    const a = h.drupal.get(A.uuid);
    a.image = { ...a.image, bytes, sha256: digest };
    await h.writeConnector();
  };

  test('the bytes change after P1 and stay changed: attempt 1 already downloads the new bytes; P2 differs from P1, so the update runs again and keeps them', async () => {
    await h.save(A.uuid, { title: 'Evidence A2' });
    h.beforeSync = () => setBytes('other.jpg', h.otherSha); // after P1, before the engine reads
    const result = await h.update([A]);
    assert.equal(result.state, 'preview-ready', JSON.stringify(result.error));
    assert.equal(h.syncs.at(-2).outcome.scope.media.reusedEvidence, 0, 'nothing is kept on evidence');
    assert.ok(h.syncs.at(-2).outcome.scope.media.downloaded >= 1, 'attempt 1 downloaded the requested image');
    assert.equal(attempts(result), 2, 'P2 differs from P1: the update ran again');
    assert.equal(await storedLead(), h.otherSha, 'the stored lead image is the current one');
    await setBytes('road.jpg', h.roadSha);
  });

  test('A→B→A between P1 and P2: the sync stores B, which does not bind to P2 (A); the retry stores A', async () => {
    assert.equal((await h.update([A])).state, 'preview-ready'); // re-baseline on A's bytes
    assert.equal(await storedLead(), h.roadSha);
    await h.save(A.uuid, { title: 'Evidence A3' });
    let articles = 0;
    h.beforeSync = () => setBytes('other.jpg', h.otherSha); // B during the sync
    h.fresh.onRequest = async (id) => {
      if (id === A.uuid && (articles += 1) === 2) await setBytes('road.jpg', h.roadSha); // back to A before P2
    };
    let result;
    try {
      result = await h.update([A]);
    } finally {
      h.fresh.onRequest = null;
    }
    assert.equal(result.state, 'preview-ready', JSON.stringify(result.error));
    assert.equal(attempts(result), 2, 'the binding refused the B bytes; the update ran again');
    assert.equal(await storedLead(), h.roadSha, 'the selected snapshot holds A, the current bytes');
  });
});

describe('W5: updateSync retry policy (bounded)', () => {
  const engine = (codes) => {
    const calls = [];
    return {
      calls,
      async selected() {
        return null;
      },
      async snapshotView() {
        throw new Error('unused');
      },
      async sync(_id, request) {
        calls.push(request.scope ? 'scoped' : 'full');
        const code = codes.shift() ?? null;
        return { accepted: code === null, status: code === null ? 'selected' : 'not-selected', code, message: '', snapshot: code === null ? 'ss_x' : null };
      },
    };
  };
  test('a lost compare-and-set: one scoped retry', async () => {
    const e = engine(['SCOPED_BASELINE_CHANGED']);
    const out = await updateSync(e, 'drupal', ['x:en'], [], {});
    assert.deepEqual(e.calls, ['scoped', 'scoped']);
    assert.equal(out.sync.accepted, true);
    assert.equal(out.summary.conflicts, 1);
  });
  test('lost twice: then one full sync, never more', async () => {
    const e = engine(['SCOPED_BASELINE_CHANGED', 'SCOPED_BASELINE_CHANGED', 'SCOPED_BASELINE_CHANGED']);
    const out = await updateSync(e, 'drupal', ['x:en'], [], {});
    assert.deepEqual(e.calls, ['scoped', 'scoped', 'full']);
    assert.equal(out.summary.fullAfterConflict, true);
    assert.equal(out.sync.accepted, false, 'a third refusal is reported, not retried');
  });
  test('any other refusal is not retried', async () => {
    const e = engine(['SOURCE_CHANGED']);
    await updateSync(e, 'drupal', ['x:en'], [], {});
    assert.deepEqual(e.calls, ['scoped']);
  });
});
