// Scoped-update regressions:
// a page a scoped Update kept from the previous snapshot WITHOUT reading it again may stay in the snapshot
// (and the preview), but it is never verified for a new publication, on any path:
//   Drupal  confirm / publish-reviewed : it is never a verified related page (RELATED_NOT_VERIFIABLE)
//   admin   runContentOperation publish (what "Publish to live" runs) : SOURCE_PAGE_NOT_REREAD
//   CLI     `foliwake publish <id> --expect` : SOURCE_PAGE_NOT_REREAD
// The refusal is the shared source guard (refuseStalePages, src/sources/snapshots.ts) before the
// publisher opens: live (pointer and generation) is unchanged. Pages that are not selected never block,
// so a verified page publishes while other pages are kept. Editor harness on SeaweedFS.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { runContentOperation } from '../../dist/operations/content-operation.js';
import { A, B, createHarness, sha, skipReason as skip } from './harness.js';

const quiet = async (fn) => {
  const log = console.log;
  const err = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.error = err;
  }
};

/** The live pointer as stored (bytes) and its generation. */
async function livePointer(h) {
  const got = await h.store.get('refs/live.json');
  if (got.status !== 'ok') return { bytes: null, generation: null };
  return { bytes: got.body.toString('utf8'), generation: JSON.parse(got.body.toString('utf8')).generation };
}

async function liveHtml(h, path) {
  const { entries } = await h.liveEntries();
  const entry = entries[path];
  return entry ? (await h.store.get(`blobs/sha256/${entry.body.replace(/^sha256:/, '')}`)).body.toString('utf8') : null;
}

const adminPublish = (h, pageId, preview) => quiet(() => runContentOperation(h.site, { kind: 'publish', pages: [pageId], expect: { preview }, requestedBy: 'admin', wait: false }));
// The CLI command as `foliwake publish <id> --expect <preview>` runs it: a refusal is thrown to the entry point (exit code 1 + the error code).
const cliPublish = async (h, pageId, preview) => {
  try {
    return await quiet(() => h.cli('publish', [pageId], { expect: preview }));
  } catch (error) {
    return { code: 1, json: { code: error.code ?? null, message: error.message } };
  }
};
const cliCode = (out) => out.json?.error?.code ?? out.json?.code ?? null;

/** Asserts every path refuses `pageId` (kept, not re-read) and live stays exactly as it was. */
async function assertRefusedEverywhere(h, upd, pageId, path) {
  const target = upd.reviewTarget;
  const related = target.related.find((r) => r.pageId === pageId);
  assert.ok(related, `${path} is shown as related`);
  assert.equal(related.selectable, false, `${path} is never a verified related page`);
  const before = await livePointer(h);
  // Drupal: confirming it is refused (400 RELATED_NOT_VERIFIABLE), so publish-reviewed can never carry it.
  const conf = await h.postConfirm(target.targetId, [A], [pageId]);
  assert.equal(conf.status, 400, JSON.stringify(conf.json));
  assert.equal(conf.json.error.code, 'RELATED_NOT_VERIFIABLE');
  assert.deepEqual(await livePointer(h), before, 'live unchanged (Drupal)');
  // Admin "Publish to live".
  await assert.rejects(adminPublish(h, pageId, target.previewRelease), (e) => e.code === 'SOURCE_PAGE_NOT_REREAD' && e.message.includes(path));
  assert.deepEqual(await livePointer(h), before, 'live unchanged (admin)');
  // CLI.
  const cli = await cliPublish(h, pageId, target.previewRelease);
  assert.notEqual(cli.code, 0);
  assert.equal(cliCode(cli), 'SOURCE_PAGE_NOT_REREAD', JSON.stringify(cli.json));
  assert.ok(cli.json.message.includes(path));
  assert.deepEqual(await livePointer(h), before, 'live unchanged (CLI)');
}

/** A fresh harness with a baseline (a full read of A, B and the list); then `change`, an edit of A and a scoped Update of A. */
async function scenario(change) {
  const h = await createHarness({ scoped: true });
  const first = await h.update([A]);
  assert.equal(first.state, 'preview-ready', JSON.stringify(first.error));
  await change(h);
  await h.save(A.uuid, { title: `Article A ${Date.now()}` });
  const upd = await h.update([A]);
  assert.equal(upd.state, 'preview-ready', JSON.stringify(upd.error));
  assert.equal(upd.sync.mode, 'scoped');
  assert.ok(upd.sync.retainedIds.includes(`${B.uuid}:en`), 'B was kept, not re-read');
  assert.ok(!upd.sync.retainedIds.includes(`${A.uuid}:en`), 'the requested page is never kept');
  const pageOf = (nativeId) => upd.reviewTarget.related.find((r) => r.nativeId === nativeId) ?? upd.reviewTarget.pages.find((p) => `${p.uuid}:${p.lang}` === nativeId);
  return { h, upd, pageOf };
}

describe('W5 F1+F2: a page kept without a new read is never published', { skip }, () => {
  describe('permission change of the plugin account (B unchanged in Drupal; the connector no longer sees its body)', () => {
    let env;
    before(async () => {
      env = await scenario(async (h) => {
        h.connectorView = (uuid) => (uuid === B.uuid ? { body: '' } : {});
        await h.writeConnector();
      });
    });
    after(() => env?.h.close());

    test('B: refused on the Drupal, admin and CLI paths; live unchanged', async () => {
      const b = env.pageOf(`${B.uuid}:en`);
      await assertRefusedEverywhere(env.h, env.upd, b.pageId, b.path);
    });

    test('the requested languages list is read (requested) but does not bind to Drupal: never selectable; admin publishes only what the connector sees now', async () => {
      const list = env.pageOf('list:en');
      assert.equal(list.selectable, false);
      assert.ok(env.upd.sync.readRequested.includes('list:en'));
      await adminPublish(env.h, list.pageId, env.upd.reviewTarget.previewRelease);
      assert.ok(!(await liveHtml(env.h, list.path)).includes('Body B one.'), 'the hidden body is not published');
    });

    test('publishing the verified page A succeeds on every path while B (kept) exists', async () => {
      const { h } = env;
      const a = env.upd.reviewTarget.pages[0];
      const g0 = (await livePointer(h)).generation ?? 0;
      const viaAdmin = await adminPublish(h, a.pageId, env.upd.reviewTarget.previewRelease);
      assert.ok(['committed', 'done'].includes(viaAdmin.result.state), viaAdmin.result.state);
      assert.ok((await livePointer(h)).generation > g0);
      await h.save(A.uuid, { title: 'Article A via CLI' });
      const second = await h.update([A]);
      const viaCli = await cliPublish(h, second.reviewTarget.pages[0].pageId, second.reviewTarget.previewRelease);
      assert.equal(viaCli.code, 0, JSON.stringify(viaCli.json));
      assert.match(await liveHtml(h, '/articles/a'), /Article A via CLI/);
      await h.save(A.uuid, { title: 'Article A via Drupal' });
      const third = await h.update([A]);
      const conf = await h.confirm(third.reviewTarget.targetId, [A]);
      assert.equal(conf.cmd?.state, 'succeeded', JSON.stringify(conf.cmd?.error ?? conf.json));
      const pub = await h.publish(conf.record.recordId, [A]);
      assert.equal(pub.state, 'succeeded', JSON.stringify(pub.error));
      assert.match(await liveHtml(h, '/articles/a'), /Article A via Drupal/);
      assert.equal(await liveHtml(h, '/articles/b'), null, 'B was never published');
    });

    test('after a full sync B is read again and verified (its current, restricted view)', async () => {
      const { h } = env;
      const full = await h.cli('sync', ['drupal']);
      assert.equal(full.code, 0, JSON.stringify(full.json));
      const preview = await h.cli('preview', []);
      assert.equal(preview.code, 0, JSON.stringify(preview.json));
      const release = preview.json.siteRelease ?? preview.json.result?.siteRelease ?? preview.json.release;
      const b = env.pageOf(`${B.uuid}:en`);
      const out = await cliPublish(h, b.pageId, release);
      assert.equal(out.code, 0, JSON.stringify(out.json));
      assert.ok(!(await liveHtml(h, b.path)).includes('Body B one.'), 'the published version is what the connector reads now');
    });
  });

  describe('same-second edit of a non-requested page without a new revision', () => {
    let env;
    before(async () => {
      env = await scenario((h) => h.saveInPlace(B.uuid, { title: 'Article B edited in place' }, { sameSecond: true }));
    });
    after(() => env?.h.close());

    test('B stays at its earlier version, reported kept, and is refused on the Drupal, admin and CLI paths; live unchanged', async () => {
      const b = env.pageOf(`${B.uuid}:en`);
      assert.equal(b.notVerifiable.includes('did not read it again'), true, b.notVerifiable);
      await assertRefusedEverywhere(env.h, env.upd, b.pageId, b.path);
    });
  });

  describe('list member edited in place (same second, no new revision): the requested languages list', () => {
    let env;
    before(async () => {
      env = await scenario((h) => h.saveInPlace(B.uuid, { body: 'Body B edited in place.' }, { sameSecond: true }));
    });
    after(() => env?.h.close());

    test('the list is requested and read again: its summary is current, it binds, and it publishes', async () => {
      const list = env.pageOf('list:en');
      assert.ok(env.upd.sync.readRequested.includes('list:en'));
      assert.equal(list.selectable, true, list.notVerifiable);
      const conf = await env.h.confirm(env.upd.reviewTarget.targetId, [A], [list.pageId]);
      assert.equal(conf.cmd?.state, 'succeeded', JSON.stringify(conf.cmd?.error ?? conf.json));
      const pub = await env.h.publish(conf.record.recordId, [A], [list.pageId]);
      assert.equal(pub.state, 'succeeded', JSON.stringify(pub.error));
      assert.match(await liveHtml(env.h, list.path), /Body B edited in place/);
    });

    test('B itself (kept) is still refused on every path', async () => {
      const b = env.pageOf(`${B.uuid}:en`);
      await assertRefusedEverywhere(env.h, env.upd, b.pageId, b.path);
    });
  });
});

// Further findings, maintained as regressions.
const selectionDir = async (h) => path.join(h.site.stateDir, 'sources', 'drupal', 'snapshots', await h.selection());
const selectedFile = (h) => path.join(h.site.stateDir, 'sources', 'drupal', 'selected.json');

describe('media evidence is disabled; a failed post-sync proof never makes kept bytes publishable', { skip }, () => {
  for (const channel of ['admin', 'cli']) {
    for (const evidence of [true, false]) {
      test(`${channel}, harness evidence ${evidence ? 'offered' : 'withheld'}: the image changes after P1 and the freshness endpoint fails; the old preview is refused, live unchanged`, async () => {
        const h = await createHarness({ scoped: true, evidence });
        try {
          const first = await h.update([A]);
          assert.equal(first.state, 'preview-ready', JSON.stringify(first.error));
          const page = first.reviewTarget.pages[0];
          const before = await livePointer(h);
          h.beforeSync = async () => {
            const a = h.drupal.get(A.uuid);
            a.image = { ...a.image, bytes: 'other.jpg', sha256: h.otherSha };
            await h.writeConnector();
            h.fresh.down = true;
          };
          const failed = await h.update([A]);
          assert.equal(failed.state, 'failed');
          assert.equal(failed.error?.code, 'CANNOT_VERIFY', JSON.stringify(failed.error));
          const sync = h.syncs.at(-1).outcome;
          assert.equal(sync.accepted, true, 'the sync itself was accepted (the proof failed after it)');
          assert.equal(sync.scope.media.reusedEvidence, 0, JSON.stringify(sync.scope.media));
          const stored = sha(await readFile(path.join(await selectionDir(h), 'files', 'media', `${h.drupal.get(A.uuid).image.file}.jpg`)));
          assert.equal(stored, h.otherSha, 'the selected snapshot holds the bytes the source had during the sync');
          if (channel === 'admin') {
            const out = await adminPublish(h, page.pageId, first.reviewTarget.previewRelease).catch((e) => ({ result: { state: 'failed', code: e.code } }));
            assert.equal(out.result.state, 'failed');
            assert.equal(out.result.code, 'PUBLISH_PREVIEW_CHANGED');
          } else {
            const out = await cliPublish(h, page.pageId, first.reviewTarget.previewRelease);
            assert.notEqual(out.code, 0);
            assert.equal(cliCode(out), 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(out.json));
          }
          assert.deepEqual(await livePointer(h), before, 'live unchanged (exact pointer bytes)');
        } finally {
          await h.close();
        }
      });
    }
  }
});

describe('missing or incomplete read records of a new selection fail closed', { skip }, () => {
  /** Baseline, same-second edit of B, scoped Update of A (B kept): the scenario of the finding. */
  async function keptB() {
    const env = await scenario((h) => h.saveInPlace(B.uuid, { title: 'B changed but not re-read' }, { sameSecond: true }));
    const b = env.pageOf(`${B.uuid}:en`);
    await assert.rejects(adminPublish(env.h, b.pageId, env.upd.reviewTarget.previewRelease), (e) => e.code === 'SOURCE_PAGE_NOT_REREAD');
    return { ...env, b };
  }
  const refusedEverywhere = async (h, pageId, preview, what) => {
    const before = await livePointer(h);
    await assert.rejects(adminPublish(h, pageId, preview), (e) => e.code === 'SOURCE_PAGE_NOT_REREAD', `${what} (admin)`);
    const cli = await cliPublish(h, pageId, preview);
    assert.notEqual(cli.code, 0);
    assert.equal(cliCode(cli), 'SOURCE_PAGE_NOT_REREAD', `${what} (CLI): ${JSON.stringify(cli.json)}`);
    assert.deepEqual(await livePointer(h), before, `live unchanged (${what})`);
  };

  test('the selection records that reads were recorded (positive evidence)', async () => {
    const h = await createHarness({ scoped: true });
    try {
      assert.equal((await h.update([A])).state, 'preview-ready');
      assert.equal(JSON.parse(await readFile(selectedFile(h), 'utf8')).reads, 'recorded');
    } finally {
      await h.close();
    }
  });

  test('acquisition.json removed: the kept page AND the requested page are refused on admin and CLI; live unchanged', async () => {
    const { h, upd, b } = await keptB();
    try {
      await unlink(path.join(await selectionDir(h), 'acquisition.json'));
      await refusedEverywhere(h, b.pageId, upd.reviewTarget.previewRelease, 'B, record missing');
      await refusedEverywhere(h, upd.reviewTarget.pages[0].pageId, upd.reviewTarget.previewRelease, 'A, record missing');
      assert.equal(await liveHtml(h, b.path), null, 'stale B never reached live');
    } finally {
      await h.close();
    }
  });

  test('read_by removed from acquisition.json: refused on admin and CLI; live unchanged', async () => {
    const { h, upd, b } = await keptB();
    try {
      const file = path.join(await selectionDir(h), 'acquisition.json');
      const record = JSON.parse(await readFile(file, 'utf8'));
      delete record.read_by;
      await writeFile(file, JSON.stringify(record));
      await refusedEverywhere(h, b.pageId, upd.reviewTarget.previewRelease, 'B, read_by missing');
      await refusedEverywhere(h, upd.reviewTarget.pages[0].pageId, upd.reviewTarget.previewRelease, 'A, read_by missing');
    } finally {
      await h.close();
    }
  });

  test('recovery: after the record is lost, the next Update reads everything (no record: full fallback) and its pages publish', async () => {
    const { h } = await keptB();
    try {
      await unlink(path.join(await selectionDir(h), 'acquisition.json'));
      const next = await h.update([A]);
      assert.equal(next.state, 'preview-ready', JSON.stringify(next.error));
      assert.equal(next.sync.mode, 'full');
      const b = next.reviewTarget.related.find((r) => r.nativeId === `${B.uuid}:en`);
      const out = await adminPublish(h, b.pageId, next.reviewTarget.previewRelease);
      assert.ok(['committed', 'done'].includes(out.result.state), out.result.state);
      assert.match(await liveHtml(h, b.path), /B changed but not re-read/, 'B published at its current version');
    } finally {
      await h.close();
    }
  });

  test('a selection written before scoped updates (no reads marker, no record) still publishes: legacy full-sync state', async () => {
    const h = await createHarness({ scoped: true });
    try {
      const first = await h.update([A]);
      assert.equal(first.state, 'preview-ready');
      const selection = JSON.parse(await readFile(selectedFile(h), 'utf8'));
      delete selection.reads;
      await writeFile(selectedFile(h), JSON.stringify(selection));
      await unlink(path.join(await selectionDir(h), 'acquisition.json'));
      const before = (await livePointer(h)).generation ?? 0;
      const out = await adminPublish(h, first.reviewTarget.pages[0].pageId, first.reviewTarget.previewRelease);
      assert.ok(['committed', 'done'].includes(out.result.state), out.result.state);
      assert.ok((await livePointer(h)).generation > before);
    } finally {
      await h.close();
    }
  });
});
