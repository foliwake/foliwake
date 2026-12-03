// Drupal editor, engine flow on the local SeaweedFS (fresh foliwake-test-* bucket, deleted
// afterwards), through the real engine paths: full sync of a snapshot source
// (a connector shaped like plugins/drupal, see harness.js), preview and
// publish via runContentOperation with the publisher's precommit check.
// Drupal itself is replaced by a fake freshness endpoint (§3) whose answers
// the tests control; the integration API is called over HTTP like Drupal's
// backend does.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { createWorker } from '../../dist/integration/worker.js';
import { openDatabase } from '../../dist/publish/db.js';
import { A, B, FIXTURE_TOKEN, FRESH_TOKEN, REVIEW_PASS, SERVICE_TOKEN, createHarness, sha, skipReason as skip, sleep } from './harness.js';

describe('Drupal editor integration engine flow on SeaweedFS', { skip }, () => {
  let h;
  const api = (...a) => h.api(...a);
  const actor = (...a) => h.actor(...a);
  const key = (...a) => h.key(...a);
  const iat = () => h.iat();
  const waitCommand = (...a) => h.waitCommand(...a);
  const update = (...a) => h.update(...a);
  const confirm = (...a) => h.confirm(...a);
  const publish = (...a) => h.publish(...a);
  const reviewed = (...a) => h.reviewed(...a);
  const liveBytes = () => h.liveBytes();
  const liveEntries = () => h.liveEntries();
  const reviewGet = (...a) => h.reviewGet(...a);
  const selection = () => h.selection();
  const drupalSave = (...a) => h.save(...a);

  before(async () => {
    h = await createHarness();
  });

  after(async () => {
    await h?.close();
  });

  // ---------------------------------------------------------------- tests

  test('auth: wrong bearer → 401; bad or old assertion → 403; capabilities carry no secret', async () => {
    assert.equal((await api('GET', '/capabilities', null, { token: 'wrong' })).status, 401);
    const caps = await api('GET', '/capabilities');
    assert.equal(caps.status, 200);
    assert.equal(caps.json.protocol, 'foliwake-integration/1');
    assert.equal(caps.json.receiptTtlSeconds, 1800);
    for (const secret of [SERVICE_TOKEN, FRESH_TOKEN, REVIEW_PASS, FIXTURE_TOKEN]) assert.ok(!caps.text.includes(secret));
    const bad = await api('POST', '/commands', { kind: 'update-preview', idempotencyKey: key('bad'), actor: actor('update-preview', [B]), pages: [A] });
    assert.equal(bad.status, 403);
    assert.equal(bad.json.error.code, 'ASSERTION_INVALID');
    const old = await api('POST', '/commands', { kind: 'update-preview', idempotencyKey: key('old'), actor: actor('update-preview', [A], [], { at: iat() - 120 }), pages: [A] });
    assert.equal(old.status, 403);
    assert.equal(old.json.error.code, 'ASSERTION_EXPIRED');
    const forged = await api('POST', '/commands', { kind: 'update-preview', idempotencyKey: key('forged'), actor: actor('update-preview', [A], [], { token: 'another-token-of-sufficient-length-000000' }), pages: [A] });
    assert.equal(forged.status, 403);
  });

  test('idempotency: same key + same request → same command; different request → 409', async () => {
    const k = key('idem');
    const body = { kind: 'update-preview', idempotencyKey: k, actor: actor('update-preview', [A]), pages: [A] };
    const first = await api('POST', '/commands', body);
    assert.equal(first.status, 202);
    const replay = await api('POST', '/commands', { ...body, actor: actor('update-preview', [A]) });
    assert.equal(replay.status, 200);
    assert.equal(replay.json.commandId, first.json.commandId);
    const other = await api('POST', '/commands', { ...body, actor: actor('update-preview', [A, B]), pages: [A, B] });
    assert.equal(other.status, 409);
    assert.equal(other.json.error.code, 'IDEMPOTENCY_CONFLICT');
    await waitCommand(first.json.commandId);
  });

  test('update → target pins and body hash; related pages are recorded, not published unless selected', async () => {
    const before = await liveEntries();
    const { target, record } = await reviewed([A]);
    // Pins: the preview release the update committed, the selected snapshot, the code of that release.
    const previewRef = JSON.parse((await h.store.get('refs/preview.json')).body.toString('utf8'));
    assert.equal(target.previewRelease, previewRef.site_release);
    assert.equal(target.sources.drupal, await selection());
    const sr = JSON.parse((await h.store.get(`preview/site-releases/${target.previewRelease}.json`)).body.toString('utf8'));
    assert.equal(target.codeRelease, sr.code_release);
    const cr = JSON.parse((await h.store.get(`preview/content-releases/${sr.content_release}.json`)).body.toString('utf8'));
    const page = target.pages[0];
    assert.equal(page.path, '/articles/a');
    assert.equal(page.nid, 11);
    const blob = (await h.store.get(`preview/blobs/sha256/${page.bodySha256}`)).body;
    assert.equal(sha(blob), page.bodySha256, 'bodySha256 is the hash of the release bytes');
    assert.equal(cr.entries['/articles/a'].body, `sha256:${page.bodySha256}`);
    // §10 related: B and the list differ from live and were not requested.
    assert.deepEqual(target.related.map((r) => [r.path, r.reason]), [['/articles', 'list'], ['/articles/b', 'new']]);
    const got = await api('GET', `/reviews/${target.targetId}`);
    assert.equal(got.status, 200);
    assert.equal(got.json.related.length, 2);
    assert.equal(got.json.freshness[0].proof.latest_revision, 1);

    const done = await publish(record.recordId, [A]);
    assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
    assert.equal(done.refresh.state, 'done');
    const after = await liveEntries();
    assert.equal(after.ref.generation, before.ref.generation + 1);
    assert.deepEqual(Object.keys(after.entries).sort(), ['/articles/a'], 'related pages were not published');
    assert.equal(done.liveRelease, after.ref.site_release);
  });

  test('a page outside the target → 400; publish takes the pins from the record (caller cannot substitute)', async () => {
    // A newer A than live, so the review is not already live (that would be an already-published no-op, §11).
    await drupalSave(A.uuid, { title: 'Article A v1b' });
    const { target, record } = await reviewed([A]);
    const outside = await api('POST', '/commands', { kind: 'publish-reviewed', idempotencyKey: key('out'), actor: actor('publish-reviewed', [B]), pages: [B], reviewRecord: record.recordId });
    assert.equal(outside.status, 400);
    assert.equal(outside.json.error.code, 'PAGE_NOT_IN_TARGET');
    const unknownRelated = await api('POST', '/commands', { kind: 'publish-reviewed', idempotencyKey: key('rel'), actor: actor('publish-reviewed', [A], ['nope']), pages: [A, { pageId: 'nope' }], reviewRecord: record.recordId });
    assert.equal(unknownRelated.status, 400);
    // Another update moves the shared preview after the confirmation. A caller passing the
    // newer pins is ignored: the publication still binds the reviewed target and is refused.
    await drupalSave(B.uuid, { title: 'Article B v2', body: 'Body B two.' });
    const newer = await update([B]);
    assert.equal(newer.state, 'preview-ready');
    const liveBefore = await liveBytes();
    const posted = await api('POST', '/commands', {
      kind: 'publish-reviewed',
      idempotencyKey: key('subst'),
      actor: actor('publish-reviewed', [A]),
      pages: [A],
      reviewRecord: record.recordId,
      expect: { preview: newer.reviewTarget.previewRelease, sources: newer.reviewTarget.sources },
      previewRelease: newer.reviewTarget.previewRelease,
    });
    const result = await waitCommand(posted.json.commandId);
    assert.equal(result.state, 'failed');
    if (h.scoped) {
      // W5: B's scoped Update did not read A again, so A is refused first, by the shared source guard (before the publisher).
      assert.equal(result.error.code, 'SOURCE_PAGE_NOT_REREAD', JSON.stringify(result.error));
      assert.match(result.error.message, /\/articles\/a/);
    } else {
      assert.equal(result.error.code, 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(result.error));
      assert.match(result.error.message, new RegExp(target.previewRelease));
    }
    assert.deepEqual(await liveBytes(), liveBefore);
  });

  test('review route: serves the target bytes after the preview advanced; toolbar outside <main>; auth; only target paths', async () => {
    const first = await reviewed([A]);
    await drupalSave(A.uuid, { title: 'Article A v2', body: 'Body A two.' });
    const second = await update([A]);
    assert.equal(second.state, 'preview-ready');
    assert.notEqual(second.reviewTarget.previewRelease, first.target.previewRelease);

    assert.equal((await reviewGet(`/review/${first.target.targetId}/articles/a`, false)).status, 401);
    const res = await reviewGet(`/review/${first.target.targetId}/articles/a`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-review-target'), first.target.targetId);
    assert.equal(res.headers.get('x-preview-release'), first.target.previewRelease);
    const html = await res.text();
    const main = /<main>\n([\s\S]*)\n<\/main>/.exec(html)[1];
    assert.equal(sha(Buffer.from(main, 'utf8')), first.target.pages[0].bodySha256, 'the reviewed body bytes are unchanged by the toolbar');
    assert.match(main, /Article A v1/);
    assert.doesNotMatch(html, /Article A v2/);
    const toolbar = /<aside data-foliwake-review-toolbar[\s\S]*?<\/aside>/.exec(html)[0];
    assert.ok(html.indexOf(toolbar) < html.indexOf('<main>'), 'the toolbar is outside <main>');
    assert.match(toolbar, new RegExp(first.target.targetId));
    assert.match(toolbar, /href="http:\/\/drupal\.example\.test\/node\/11\/edit"/);
    assert.match(toolbar, new RegExp(`href="http://drupal\\.example\\.test/admin/content/website/publish/${first.target.targetId}"`));
    // Media referenced by the body and the target's code are served; nothing else.
    const mediaPath = /src="(\/media\/[0-9a-f]{64}\.jpg)"/.exec(main)?.[1];
    assert.ok(mediaPath, 'the article has its lead image');
    assert.equal((await reviewGet(mediaPath)).status, 200);
    assert.equal((await reviewGet(mediaPath, false)).status, 401);
    // An article uses no components, so the shell links no component stylesheet.
    assert.doesNotMatch(html, /data-component-css/);
    const css = /href="(\/review\/[^"]+\.css)"/.exec(html)?.[1];
    assert.ok(css);
    assert.equal((await reviewGet(css)).status, 200);
    assert.equal((await reviewGet(`/review/${first.target.targetId}/articles/zzz`)).status, 404);
    assert.equal((await reviewGet(`/review/rt_${'0'.repeat(32)}/articles/a`)).status, 404);
    // Preview Markdown URLs are explicitly not offered on pinned review links (this slice):
    // after the login, a documented 404 that never falls through to the shared preview.
    assert.equal((await reviewGet(`/review/${first.target.targetId}/articles/a.md`, false)).status, 401);
    const md = await reviewGet(`/review/${first.target.targetId}/articles/a.md`);
    assert.equal(md.status, 404);
    assert.equal(md.headers.get('x-markdown-unavailable'), 'review-route');
    assert.match(md.headers.get('content-type'), /^text\/plain/);
    assert.doesNotMatch(await md.text(), /Body A/);
    // Plain HTML URLs are not offered on review links either.
    const plain = await reviewGet(`/review/${first.target.targetId}/articles/a.plain.html`);
    assert.equal(plain.status, 404);
    assert.doesNotMatch(await plain.text(), /Body A/);
    // A related page of the target is reviewable too.
    assert.equal((await reviewGet(`/review/${first.target.targetId}/articles`)).status, 200);
  });

  test('newer save after review, with NO sync between review and publish → confirm fails / publish refused SOURCE_CHANGED', async () => {
    const { target, record } = await reviewed([A]);
    const snapshot = await selection();
    const liveBefore = await liveBytes();
    await drupalSave(A.uuid, { title: 'Article A v3', body: 'Body A three.' }); // revision +1, no sync
    const conf = await confirm(target.targetId, [A]);
    assert.equal(conf.status, 202, 'confirm never waits for Drupal');
    assert.equal(conf.cmd.state, 'failed');
    assert.equal(conf.cmd.error.code, 'SOURCE_CHANGED');
    const result = await publish(record.recordId, [A]);
    assert.equal(result.state, 'failed');
    assert.equal(result.error.code, 'SOURCE_CHANGED');
    assert.match(result.error.message, /Update preview and review again/);
    assert.deepEqual(await liveBytes(), liveBefore, 'live unchanged');
    assert.equal(await selection(), snapshot, 'no sync ran between review and publish');
  });

  test('pending draft → PENDING_DRAFT (at update and at confirm)', async () => {
    const { target } = await reviewed([A]);
    h.drupal.get(A.uuid).draft = true;
    try {
      const conf = await confirm(target.targetId, [A]);
      assert.equal(conf.status, 202, 'confirm never waits for Drupal');
      assert.equal(conf.cmd.state, 'failed');
      assert.equal(conf.cmd.error.code, 'PENDING_DRAFT');
      const upd = await update([A]);
      assert.equal(upd.state, 'failed');
      assert.equal(upd.error.code, 'PENDING_DRAFT');
    } finally {
      h.drupal.get(A.uuid).draft = false;
    }
  });

  test('same revision, other file bytes (digest) → SOURCE_CHANGED', async () => {
    const { target } = await reviewed([A]);
    const image = h.drupal.get(A.uuid).image;
    const original = image.sha256;
    image.sha256 = sha('replaced image bytes, same size'); // the file is overwritten in place: no new revision
    try {
      const conf = await confirm(target.targetId, [A]);
      assert.equal(conf.status, 202, 'confirm never waits for Drupal');
      assert.equal(conf.cmd.state, 'failed');
      assert.equal(conf.cmd.error.code, 'SOURCE_CHANGED');
    } finally {
      image.sha256 = original;
    }
  });

  test('freshness endpoint unreachable → CANNOT_VERIFY (confirm and publish refused), live unchanged', async () => {
    const { target, record } = await reviewed([A]);
    const liveBefore = await liveBytes();
    h.fresh.down = true;
    try {
      const conf = await confirm(target.targetId, [A]);
      assert.equal(conf.status, 202, 'confirm never waits for Drupal');
      assert.equal(conf.cmd.state, 'failed');
      assert.equal(conf.cmd.error.code, 'CANNOT_VERIFY');
      const result = await publish(record.recordId, [A]);
      assert.equal(result.state, 'failed');
      assert.equal(result.error.code, 'CANNOT_VERIFY');
      assert.ok(!result.error.message.includes(FRESH_TOKEN));
    } finally {
      h.fresh.down = false;
    }
    assert.deepEqual(await liveBytes(), liveBefore);
    // Retry against the same pins (the failed command freed the record).
    const retry = await publish(record.recordId, [A]);
    assert.equal(retry.state, 'succeeded', JSON.stringify(retry.error));
  });

  test('expired receipt → REVIEW_EXPIRED, nothing published', async () => {
    const rt = h.service.runtimes.get('ultra');
    const ttl = rt.config.receiptTtlSeconds;
    await drupalSave(A.uuid, { title: 'Article A v4', body: 'Body A four.' });
    rt.config.receiptTtlSeconds = 1;
    let reviewedPair;
    try {
      reviewedPair = await reviewed([A]);
    } finally {
      rt.config.receiptTtlSeconds = ttl;
    }
    await sleep(1100);
    const liveBefore = await liveBytes();
    const result = await publish(reviewedPair.record.recordId, [A]);
    assert.equal(result.state, 'failed');
    assert.equal(result.error.code, 'REVIEW_EXPIRED');
    assert.deepEqual(await liveBytes(), liveBefore);
  });

  test('a change seen by the precommit read → precommit-rejected; live unchanged', async () => {
    await drupalSave(A.uuid, { title: 'Article A v5', body: 'Body A five.' });
    const { record } = await reviewed([A]);
    const liveBefore = await liveBytes();
    let reads = 0;
    h.fresh.onRequest = (uuid) => {
      if (uuid !== A.uuid) return;
      reads += 1;
      if (reads === 2) h.drupal.get(A.uuid).vid += 1; // 1: execution start, 2: precommit
    };
    try {
      const result = await publish(record.recordId, [A]);
      assert.equal(result.state, 'precommit-rejected', JSON.stringify(result));
      assert.equal(result.error.code, 'SOURCE_CHANGED');
      assert.equal(reads, 2);
    } finally {
      h.fresh.onRequest = null;
      h.drupal.get(A.uuid).vid -= 1;
    }
    assert.deepEqual(await liveBytes(), liveBefore, 'refs/live.json unchanged');
  });

  test('RESIDUAL WINDOW (plan §6.3, D17): a save after the final precommit read is NOT detected; recorded, not hidden', async () => {
    await drupalSave(A.uuid, { title: 'Article A v6', body: 'Body A six.' });
    const { record } = await reviewed([A]);
    let reads = 0;
    h.fresh.afterAnswer = (uuid) => {
      if (uuid !== A.uuid) return;
      reads += 1;
      if (reads === 2) h.drupal.get(A.uuid).vid += 1; // a save lands right after the final read, before the CAS
    };
    let result;
    try {
      result = await publish(record.recordId, [A]);
    } finally {
      h.fresh.afterAnswer = null;
    }
    assert.equal(result.state, 'succeeded', 'the reviewed output was published although Drupal moved after the final check');
    const live = await liveEntries();
    assert.equal(live.ref.site_release, result.liveRelease);
    // It is visible afterwards: the state shows the latest target's proof is older than Drupal now.
    const state = await api('GET', `/pages/${A.uuid}/en/state`);
    assert.equal(state.json.reviewTarget.proof.latest_revision, h.drupal.get(A.uuid).vid - 1);
    assert.equal(state.json.live.contains, true);
    h.drupal.get(A.uuid).vid -= 1;
  });

  test('multi-page: one update → one target; publishing A, B and the explicitly selected list runs as one publish', async () => {
    await drupalSave(B.uuid, { title: 'Article B v3', body: 'Body B three.' });
    const before = await liveEntries();
    const { target, record } = await reviewed([A, B]);
    assert.deepEqual(target.pages.map((p) => p.path).sort(), ['/articles/a', '/articles/b']);
    const list = target.related.find((r) => r.reason === 'list');
    assert.ok(list, JSON.stringify(target.related));
    const states = await api('POST', '/pages/states', { pages: [A, B] });
    assert.equal(states.status, 200);
    assert.deepEqual(states.json.pages.map((p) => p.reviewTarget.targetId), [target.targetId, target.targetId]);
    const result = await publish(record.recordId, [A, B], [list.pageId]);
    assert.equal(result.state, 'succeeded', JSON.stringify(result.error));
    const after = await liveEntries();
    assert.equal(after.ref.generation, before.ref.generation + 1, 'one publication');
    assert.deepEqual(Object.keys(after.entries).sort(), ['/articles', '/articles/a', '/articles/b']);
    const db = openDatabase(h.site.dbPath);
    try {
      const op = db.loadIntent(after.ref.operation);
      assert.deepEqual([...op.pages].sort(), [list.pageId, target.pages[0].pageId, target.pages[1].pageId].sort());
    } finally {
      db.close();
    }
  });

  // Last: it halts the service's worker.
  test('crash after the intent association and the commit → resumed worker reconciles without a second publish', async () => {
    await drupalSave(A.uuid, { title: 'Article A v7', body: 'Body A seven.' });
    const { record } = await reviewed([A]);
    const before = await liveEntries();
    h.crashNextPublish = true;
    const posted = await api('POST', '/commands', { kind: 'publish-reviewed', idempotencyKey: key('crash'), actor: actor('publish-reviewed', [A]), pages: [A], reviewRecord: record.recordId });
    const rt = h.service.runtimes.get('ultra');
    // Wait until the commit landed while the command still says commit-pending (association written).
    const deadline = Date.now() + 60_000;
    let cmd;
    for (;;) {
      cmd = rt.store.getCommand(posted.json.commandId);
      const live = await liveEntries();
      if (cmd.state === 'commit-pending' && live.ref.generation === before.ref.generation + 1) break;
      if (Date.now() > deadline) throw new Error(`no crash point reached: ${cmd.state}`);
      await sleep(50);
    }
    assert.ok(cmd.intentId, 'association written before the CAS');
    h.service.worker.halt(); // the process dies: no state recorded after the commit, lease kept
    const committed = await liveEntries();
    assert.equal(committed.ref.operation, cmd.intentId);

    await sleep(1600); // the lease expires
    const restarted = createWorker(h.service.runtimes, { leaseMs: 1500, pollMs: 100, refreshTimeoutMs: 10_000, log: () => {} });
    await restarted.drain();
    const resumed = rt.store.getCommand(posted.json.commandId);
    assert.equal(resumed.state, 'succeeded', JSON.stringify(resumed));
    assert.equal(resumed.attempt, 2);
    const after = await liveEntries();
    assert.equal(after.ref.generation, before.ref.generation + 1, 'no second publish');
    assert.equal(after.ref.operation, cmd.intentId);
    const db = openDatabase(h.site.dbPath);
    try {
      const publishes = db.allOperations().filter((row) => row.kind === 'content_publish' && row.created_at >= cmd.createdAt);
      assert.equal(publishes.length, 1, 'exactly one publisher operation for the command');
    } finally {
      db.close();
    }
    restarted.stop();
  });
});
