// `page unpreview` (src/publish/unpreview.ts): one page leaves the preview by its path, live is never
// touched. A page that is not live leaves the preview; a live page with an unpublished edit shows its
// live version in the preview again; a page the preview shows as it is live is refused (unpublish
// takes it off both), and so is a preview that changed before the commit (never re-targeted). The other preview entries are kept as a selected-page update keeps them. Memory store.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { cleanupAll, helpPage, live, open, questionsPage, readJson, setup, writeContent } from './helpers.js';

after(cleanupAll);

async function previewState(store) {
  const ref = await readJson(store, 'refs/preview.json');
  const sr = await readJson(store, `preview/site-releases/${ref.site_release}.json`);
  const cr = await readJson(store, `preview/content-releases/${sr.content_release}.json`);
  return { ref, sr, cr };
}

const byPage = (cr) => Object.fromEntries(Object.entries(cr.entries).map(([p, e]) => [e.page_id, { path: p, body: e.body }]));

// Live: home + questions. Preview: questions edited (unpublished edit of a live page) and help (not live).
async function previewWithDrafts() {
  const ctx = await setup();
  const { ws, publisher } = ctx;
  assert.ok(['committed', 'done'].includes((await publisher.publish({ pages: ['home', 'questions'] })).state));
  await writeContent(ws, 'questions.md', questionsPage('Draft answer.'));
  await writeContent(ws, 'help.md', helpPage('Draft help.'));
  const full = await publisher.preview({});
  assert.equal(full.state, 'done', JSON.stringify(full));
  return ctx;
}

test('a page that is not live leaves the preview; live and the other preview entries are unchanged', async () => {
  const { store, publisher } = await previewWithDrafts();
  const before = await previewState(store);
  const liveBefore = await store.get('refs/live.json');
  assert.ok(byPage(before.cr).help, 'help is in the preview');

  const out = await publisher.unpreview({ path: '/help', expectPreview: before.ref.site_release, requestedBy: 'test' });
  assert.ok(['committed', 'done'].includes(out.state), JSON.stringify(out));
  assert.match(out.message, /Page "help" left the preview; live is unchanged/);
  const after = await previewState(store);
  assert.notEqual(after.ref.site_release, before.ref.site_release);
  assert.deepEqual(Object.keys(after.cr.entries).sort(), ['/', '/questions']);
  const kept = byPage(before.cr);
  assert.deepEqual(byPage(after.cr).questions, kept.questions, 'the unpublished edit of another page is kept');
  assert.deepEqual(byPage(after.cr).home, kept.home);
  assert.deepEqual((await store.get('refs/live.json')).body, liveBefore.body, 'live is untouched');
  publisher.close();
});

test('a live page with an unpublished edit shows its live version in the preview again; live is untouched', async () => {
  const { store, publisher } = await previewWithDrafts();
  const before = await previewState(store);
  const liveBefore = await live(store);
  assert.notEqual(before.cr.entries['/questions'].body, liveBefore.cr.entries['/questions'].body, 'the preview holds an edit');

  const out = await publisher.unpreview({ path: '/questions', expectPreview: before.ref.site_release });
  assert.ok(['committed', 'done'].includes(out.state), JSON.stringify(out));
  assert.match(out.message, /shows its live version in the preview again/);
  const after = await previewState(store);
  assert.equal(after.cr.entries['/questions'].body, liveBefore.cr.entries['/questions'].body);
  assert.ok(after.cr.entries['/help'], 'the other unpublished page stays in the preview');
  assert.deepEqual((await live(store)).ref, liveBefore.ref, 'live is untouched');
  publisher.close();
});

test('refused, nothing changed: an unknown path, a page the preview shows as live, another preview than expected', async () => {
  const { store, publisher } = await previewWithDrafts();
  const before = await previewState(store);
  const unknown = await publisher.unpreview({ path: '/nope', expectPreview: before.ref.site_release });
  assert.equal(unknown.code, 'PUBLISH_NOT_IN_PREVIEW');
  const asLive = await publisher.unpreview({ path: '/', expectPreview: before.ref.site_release });
  assert.equal(asLive.code, 'PUBLISH_PREVIEW_IS_LIVE');
  assert.match(asLive.message, /page unpublish/);
  const moved = await publisher.unpreview({ path: '/help', expectPreview: `sr_${'0'.repeat(32)}` });
  assert.equal(moved.code, 'PUBLISH_SUPERSEDED');
  const bad = await publisher.unpreview({ path: 'help' });
  assert.equal(bad.code, 'PUBLISH_BAD_REQUEST');
  assert.equal((await previewState(store)).ref.site_release, before.ref.site_release, 'the preview is unchanged');
  publisher.close();
});

test('refused when the preview changes before the commit (another preview meanwhile); it is never re-targeted', async () => {
  const { ws, store, publisher } = await previewWithDrafts();
  const first = await previewState(store);
  // A second preview: the one the caller reviews.
  await writeContent(ws, 'help.md', helpPage('Draft help, again.'));
  assert.equal((await publisher.preview({})).state, 'done');
  const reviewed = await previewState(store);
  publisher.close();
  // Right before the unpreview's commit, the preview ref moves on (another writer) to another release.
  let moved = false;
  const racing = await open(ws, store, {
    hooks: {
      afterPrepared: async (intent) => {
        if (moved || !intent.unpreview) return;
        moved = true;
        const current = await store.get('refs/preview.json');
        const ref = JSON.parse(current.body.toString('utf8'));
        const next = Buffer.from(JSON.stringify({ ...ref, site_release: first.ref.site_release, generation: ref.generation + 1 }));
        assert.equal((await store.putIfMatch('refs/preview.json', next, current.token, 'application/json')).status, 'ok');
      },
    },
  });
  try {
    const out = await racing.unpreview({ path: '/help', expectPreview: reviewed.ref.site_release });
    assert.ok(moved, 'the preview moved on before the commit');
    assert.equal(out.code, 'PUBLISH_PRECOMMIT_REJECTED', JSON.stringify(out));
    assert.match(out.message, /The preview changed while this page was being removed from it .*nothing was changed\. Look at the preview again and run the command again/);
    const after = JSON.parse((await store.get('refs/preview.json')).body.toString('utf8'));
    assert.equal(after.site_release, first.ref.site_release, 'the newer preview is left as it is (not re-targeted)');
  } finally {
    racing.close();
  }
});
