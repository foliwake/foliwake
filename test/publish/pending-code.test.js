// New code waiting in preview («merge to main = release»;
// src/publish/pending-code.ts). A content preview while a migration's code is not live keeps it,
// rebuilt on that code; publishing pages meanwhile builds them on live code (live never gets a mix);
// the pending release then goes live only when the preview holds every live change since.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

import { reviewRecheck } from '../../dist/publish/expected-version.js';
import { cleanupAll, commitCode, editFile, git, live, readJson, setup, writeContent } from './helpers.js';

after(cleanupAll);

const page = (id, text = 'Text.') => `---\nid: ${id}\npath: /${id}\ntitle: ${id}\n---\n# ${id}\n\n${text}\n`;

/** `files`: more files of the waiting code. */
async function pendingSite(files = {}) {
  const site = await setup();
  await writeContent(site.ws, 'a.md', page('a'));
  await writeContent(site.ws, 'b.md', page('b'));
  const published = await site.publisher.publish({ pages: ['a', 'b'], requestedBy: 'test' });
  assert.ok(['committed', 'done'].includes(published.state), JSON.stringify(published));
  const liveCode = (await live(site.store)).sr.code_release;
  await editFile(site.ws, 'styles/styles.css', (text) => `${text}\n/* new design */\n`);
  for (const [file, text] of Object.entries(files)) await writeFile(path.join(site.ws, file), text);
  if (Object.keys(files).length > 0) git(site.ws, 'add', ...Object.keys(files));
  commitCode(site.ws, 'new design');
  const code = await site.publisher.prepareCode({ requestedBy: 'test' });
  assert.equal(code.state, 'done', JSON.stringify(code));
  const prepared = await site.publisher.prepareMigration({ codeRelease: code.codeRelease, requestedBy: 'test' });
  assert.equal(prepared.state, 'done', JSON.stringify(prepared));
  return { ...site, liveCode, code: code.codeRelease, prepared: prepared.siteRelease, liveBefore: published.siteRelease };
}

const html = async (store, entry, prefix = 'preview/') => (await store.get(`${prefix}blobs/sha256/${entry.body.slice(7)}`)).body.toString('utf8');
const previewHtml = async (store, sr, pageId) => html(store, await previewEntry(store, sr, pageId));
const previewSr = (store, sr) => readJson(store, `preview/site-releases/${sr}.json`);
const previewEntry = async (store, sr, pageId) => {
  const cr = await readJson(store, `preview/content-releases/${(await previewSr(store, sr)).content_release}.json`);
  return Object.values(cr.entries).find((entry) => entry.page_id === pageId);
};

test('a full content preview while new code waits rebuilds every page on that code; the pending release stays', async () => {
  const { ws, store, publisher, code, liveCode } = await pendingSite();
  await writeContent(ws, 'b.md', page('b', 'Edited for the full preview.'));
  const result = await publisher.preview({ requestedBy: 'test' });
  assert.equal(result.state, 'done', JSON.stringify(result));
  const version = await publisher.previewVersion();
  assert.equal(version.preview_update, 'migration');
  assert.equal(version.code_release, code);
  assert.equal(version.live_code_release, liveCode);
  assert.match(result.message, /still waiting in preview/);
  assert.match(await previewHtml(store, result.siteRelease, 'b'), /Edited for the full preview/);
  assert.equal((await live(store)).sr.code_release, liveCode, 'live unchanged');
});

test('a selected content preview while new code waits builds the edited page on that code and keeps the other pages', async () => {
  const { ws, store, publisher, code, prepared, liveBefore } = await pendingSite();
  const bBefore = await previewEntry(store, prepared, 'b');
  await writeContent(ws, 'a.md', page('a', 'Edited text.'));
  const result = await publisher.preview({ pages: ['a'], requestedBy: 'test' });
  assert.equal(result.state, 'done', JSON.stringify(result));
  const sr = await previewSr(store, result.siteRelease);
  assert.equal(sr.preview_update, 'migration');
  assert.equal(sr.code_release, code);
  assert.equal(sr.live_site_release, liveBefore, 'the live release it was prepared on is kept');
  assert.match(await previewHtml(store, result.siteRelease, 'a'), /Edited text/);
  assert.deepEqual(await previewEntry(store, result.siteRelease, 'b'), bBefore, 'other pages kept as built');
  const released = await publisher.commitMigration({ preview: result.siteRelease, requestedBy: 'test' });
  assert.ok(['committed', 'done'].includes(released.state), JSON.stringify(released));
  assert.equal((await live(store)).sr.code_release, code);
});

test('publishing a page while new code waits builds it on live code; the pending release still goes live afterwards', async () => {
  const { ws, store, publisher, code, liveCode } = await pendingSite();
  await writeContent(ws, 'a.md', page('a', 'Published while code waits.'));
  const updated = await publisher.preview({ pages: ['a'], requestedBy: 'test' });
  assert.equal(updated.state, 'done', JSON.stringify(updated));

  const published = await publisher.publish({ pages: ['a'], expect: { preview: updated.siteRelease }, requestedBy: 'test' });
  assert.ok(['committed', 'done'].includes(published.state), JSON.stringify(published));
  assert.match(published.message, /went live on the current live code/);
  const now = await live(store);
  assert.equal(now.sr.code_release, liveCode, 'live keeps its code: no mix');
  const liveA = Object.values(now.cr.entries).find((entry) => entry.page_id === 'a');
  assert.equal(liveA.metadata.compiled_with ?? liveCode, liveCode);
  assert.notEqual(liveA.source_digest, undefined);

  // The pending preview holds that page's text, so its release loses nothing.
  const released = await publisher.commitMigration({ preview: updated.siteRelease, requestedBy: 'test' });
  assert.ok(['committed', 'done'].includes(released.state), JSON.stringify(released));
  const after = await live(store);
  assert.equal(after.sr.code_release, code);
  assert.match(await html(store, Object.values(after.cr.entries).find((entry) => entry.page_id === 'a'), ''), /Published while code waits/);
});

test('while new code waits every review on a branch host is refused, also one on live code: neither shows what goes live', async () => {
  // Live code has no default dialect; the waiting code has blocks-v3, where `---` separates two sections.
  const { ws, store, publisher, code, liveCode } = await pendingSite({ 'site.yaml': 'version: 1\nauthoring: blocks-v3\n' });
  await writeContent(ws, 'a.md', page('a', 'One.\n\n---\n\nTwo.'));
  const { siteRelease: preview } = await publisher.preview({ pages: ['a'], requestedBy: 'test' });
  assert.match(await previewHtml(store, preview, 'a'), /data-section/, 'the stored body every branch host shows');
  const before = (await live(store)).ref.site_release;
  const publish = (expect) => publisher.publish({ pages: ['a'], expect, requestedBy: 'test' });
  for (const seen of [code, liveCode, `cd_${'0'.repeat(64)}`]) {
    const refused = await publish({ preview, code: seen });
    assert.equal(refused.code, 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(refused));
    assert.ok(refused.message.includes(`with code ${seen}, while new code ${code} waits`), refused.message);
    assert.match(refused.message, /Review the page in the preview .*, or first release the waiting code/);
    assert.equal((await live(store)).ref.site_release, before, 'live unchanged');
  }
  const published = await publish({ preview }); // a review of the preview: same source, built on live code
  assert.ok(['committed', 'done'].includes(published.state), JSON.stringify(published));
  const entry = Object.values((await live(store)).cr.entries).find(({ page_id: id }) => id === 'a');
  assert.doesNotMatch(await html(store, entry, ''), /data-section/);
});

test('right before a live write a branch review is refused again when new code waits in its preview', async () => {
  const [liveCode, waiting] = ['a', 'b'].map((digit) => `cd_${digit.repeat(64)}`);
  const preview = `sr_${'1'.repeat(32)}`;
  const reviewed = (codeRelease) => ({ preview_update: 'migration', code_release: codeRelease });
  const recheck = (codeRelease, expect) => {
    const db = { raw: new DatabaseSync(':memory:') }; // a site with no retired source
    const core = { store: {}, db, site: 'local', readRecord: async () => reviewed(codeRelease) };
    const readRef = async () => ({ ref: { site_release: preview } });
    const forEachBounded = async (items, fn) => void (await Promise.all(items.map(fn)));
    const { recheckReviewed } = reviewRecheck(core, {
      liveCode: { beforeCas: async () => {} },
      readRef,
      forEachBounded,
      requireRedirectDelivery: async () => {},
    });
    return recheckReviewed({ kind: 'content_publish', snapshot: [], expect: { preview, ...expect } }, { code_release: liveCode });
  };
  for (const code of [liveCode, waiting]) {
    await assert.rejects(recheck(waiting, { code }), { code: 'PUBLISH_PREVIEW_CHANGED', message: /waits in that preview/ });
  }
  await recheck(waiting, {}); // a review of the preview itself
  await recheck(liveCode, { code: liveCode }); // nothing waits
});

test('publishing a page whose source changed after the pending preview is refused (not as reviewed)', async () => {
  const { ws, publisher } = await pendingSite();
  await writeContent(ws, 'a.md', page('a', 'Previewed.'));
  const updated = await publisher.preview({ pages: ['a'], requestedBy: 'test' });
  await writeContent(ws, 'a.md', page('a', 'Changed after the preview.'));
  const refused = await publisher.publish({ pages: ['a'], expect: { preview: updated.siteRelease }, requestedBy: 'test' });
  assert.equal(refused.code, 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(refused));
});

test('the pending release is refused when live changed with text the preview does not hold', async () => {
  const { ws, store, publisher, prepared, liveCode } = await pendingSite();
  await writeContent(ws, 'b.md', page('b', 'Published without updating the preview.'));
  const published = await publisher.publish({ pages: ['b'], requestedBy: 'test' });
  assert.ok(['committed', 'done'].includes(published.state), JSON.stringify(published));
  const refused = await publisher.commitMigration({ preview: prepared, requestedBy: 'test' });
  assert.equal(refused.code, 'PUBLISH_SUPERSEDED', JSON.stringify(refused));
  assert.match(refused.message, /does not hold those changes: b/);
  assert.equal((await live(store)).sr.code_release, liveCode);
});

test('reviewMigration reports what an automatic release checks', async () => {
  const { publisher, prepared, code, liveBefore } = await pendingSite();
  const review = await publisher.reviewMigration(prepared);
  assert.equal(review.codeRelease, code);
  assert.equal(review.migration, true);
  assert.equal(review.pages, 2);
  assert.deepEqual(review.notBuilt, []);
  assert.deepEqual(review.added, []);
  assert.deepEqual(review.problems, []);
  assert.equal(review.contract, null);
  assert.equal(review.preparedOn, liveBefore);
  assert.equal(review.liveSiteRelease, liveBefore);
});
