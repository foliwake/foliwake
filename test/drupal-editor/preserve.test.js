// Preview-preserve through the Drupal editor integration:
// a site with three sources — the Drupal-like connector, a Google-Docs-like and a
// Git-Markdown-like fixture source — on the local SeaweedFS (fresh foliwake-test-*
// bucket, deleted afterwards). A full preview shows unpublished pages of every
// source and an unpublished edit of a live Drupal article; one Drupal article is
// then updated through the integration API. Every unrelated preview page must stay
// with identical body/media, and publishing the reviewed article must change only it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { A, B, createHarness, sha, skipReason as skip } from './harness.js';

describe('preview-preserve: Drupal update keeps Docs/Git/other Drupal preview pages (SeaweedFS)', { skip }, () => {
  let h;
  before(async () => {
    h = await createHarness({ extraSources: [{ id: 'gdocs', owns: ['/company'] }, { id: 'github', owns: ['/lessons'] }] });
  });
  after(async () => {
    await h?.close();
  });

  const channel = async (name) => {
    const prefix = name === 'preview' ? 'preview/' : '';
    const ref = JSON.parse((await h.store.get(`refs/${name}.json`)).body.toString('utf8'));
    const sr = JSON.parse((await h.store.get(`${prefix}site-releases/${ref.site_release}.json`)).body.toString('utf8'));
    const cr = JSON.parse((await h.store.get(`${prefix}content-releases/${sr.content_release}.json`)).body.toString('utf8'));
    return { ref, sr, entries: cr.entries };
  };
  // path → { page, body, media } (the identity the task compares).
  const identity = (entries) => Object.fromEntries(Object.entries(entries).map(([p, e]) => [p, { page: e.page_id, body: e.body, media: e.media }]));

  test('full preview → selected Drupal update via the API → unrelated pages identical → publish the article → live has only that change', async () => {
    const gdocs = (body) => [
      { nativeId: 'doc:about', path: '/company/about', title: 'About us', body, image: { name: 'about.jpg', file: 'other.jpg', alt: 'About' } },
      { nativeId: 'doc:approach', path: '/company/approach', title: 'Our approach', body: 'Approach, never published.' },
    ];
    const github = [
      { nativeId: 'lesson:intro', path: '/lessons/intro', title: 'Intro', body: 'Intro lesson.' },
      { nativeId: 'lesson:grow-lamps', path: '/lessons/grow-lamps', title: 'Grow lamps', body: 'Unpublished lesson.', image: { name: 'lamps.jpg', file: 'road.jpg', alt: 'Lights' } },
    ];
    await h.writeExtra('gdocs', gdocs('About v1.'), 'g1');
    await h.writeExtra('github', github, 'c1');
    const synced = await h.cli('sync');
    assert.equal(synced.code, 0, JSON.stringify(synced.json));
    const ids = Object.fromEntries(synced.json.results.flatMap((r) => r.items.map((i) => [i.path, i.page_id])));

    // Live: both Drupal articles, the list, About and Intro (Approach and Grow lamps stay unpublished).
    assert.equal((await h.cli('preview')).code, 0);
    let preview = await channel('preview');
    const toPublish = ['/articles/a', '/articles/b', '/articles', '/company/about', '/lessons/intro'].map((p) => ids[p]);
    const pub = await h.cli('publish', toPublish, { expect: preview.ref.site_release });
    assert.equal(pub.code, 0, JSON.stringify(pub.json));

    // Drafts: an unpublished edit of the live Drupal article B (synced, previewed) and of About.
    // (B no longer links to A, so it is unrelated to A: a link would render A's new title into B.)
    await h.save(B.uuid, { title: 'Article B v2', body: 'Body B two, unpublished.', linkTo: null });
    await h.writeExtra('gdocs', gdocs('About v2, unpublished edit.'), 'g2');
    assert.equal((await h.cli('sync')).code, 0);
    assert.equal((await h.cli('preview')).code, 0);
    const before = await channel('preview');
    const liveBefore = await channel('live');
    assert.ok(before.entries['/company/approach'] && before.entries['/lessons/grow-lamps'], 'unpublished pages are in the full preview');
    assert.ok(!liveBefore.entries['/company/approach'] && !liveBefore.entries['/lessons/grow-lamps']);
    assert.notEqual(before.entries['/articles/b'].body, liveBefore.entries['/articles/b'].body, 'B has a newer edit in preview');
    assert.notEqual(before.entries['/company/about'].body, liveBefore.entries['/company/about'].body);

    // Update exactly one Drupal article through the integration API.
    await h.save(A.uuid, { title: 'Article A v2', body: 'Body A two.' });
    const upd = await h.update([A]);
    assert.equal(upd.state, 'preview-ready', JSON.stringify(upd.error));
    preview = await channel('preview');
    assert.equal(preview.ref.generation, before.ref.generation + 1);
    const was = identity(before.entries);
    const now = identity(preview.entries);
    assert.deepEqual(Object.keys(now).sort(), Object.keys(was).sort(), 'no page disappeared from the preview');
    for (const p of Object.keys(was)) {
      if (p === '/articles/a' || p === '/articles') continue; // the updated article and the list that shows its title
      assert.deepEqual(now[p], was[p], `${p}: identical body and media after the update`);
    }
    assert.notEqual(now['/articles/a'].body, was['/articles/a'].body);
    assert.equal(preview.sr.preview_update, 'selected');
    assert.equal(preview.sr.retained_from, before.ref.site_release);
    // Every preview object resolves (protected images included), keys never double-prefixed.
    for (const [p, e] of Object.entries(preview.entries)) {
      const blob = await h.store.get(`preview/blobs/sha256/${e.body.slice(7)}`);
      assert.equal(sha(blob.body), e.body.slice(7), `${p} body`);
      for (const key of e.media) {
        assert.match(key, /^preview\/media\/[0-9a-f]{64}\.[a-z]+$/);
        const media = await h.store.get(key);
        assert.equal(media.status, 'ok', `${p} ${key}`);
        assert.equal(sha(media.body), key.slice('preview/media/'.length, 'preview/media/'.length + 64));
      }
    }
    assert.ok(now['/articles/a'].media.length > 0 && now['/company/about'].media.length > 0 && now['/lessons/grow-lamps'].media.length > 0);
    // The live pointer and content did not move.
    assert.deepEqual(await channel('live'), liveBefore);
    // Kept pages are not review candidates; only Drupal pages differing from live are related.
    const target = upd.reviewTarget;
    assert.deepEqual(target.pages.map((p) => p.path), ['/articles/a']);
    assert.deepEqual(target.related.map((r) => r.path).sort(), ['/articles', '/articles/b']);

    // Publish only the reviewed article.
    const conf = await h.confirm(target.targetId, [A]);
    assert.equal(conf.cmd.state, 'succeeded', JSON.stringify(conf.cmd.error));
    const done = await h.publish(conf.record.recordId, [A]);
    assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
    const liveAfter = await channel('live');
    assert.equal(liveAfter.ref.generation, liveBefore.ref.generation + 1);
    const changed = Object.keys({ ...liveAfter.entries, ...liveBefore.entries }).filter((p) => JSON.stringify(liveAfter.entries[p]) !== JSON.stringify(liveBefore.entries[p]));
    assert.deepEqual(changed, ['/articles/a'], 'live contains only the selected change');
    assert.equal(liveAfter.entries['/articles/a'].body, preview.entries['/articles/a'].body);
    assert.deepEqual((await channel('preview')).ref, preview.ref, 'publishing does not move the preview');
  });
});
