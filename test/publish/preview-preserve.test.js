// Preview-preserve (releases contract §3.4 amendment):
// an explicit selected-page preview update replaces only the requested pages
// in the current preview and keeps every other preview entry — unpublished
// pages and unpublished edits of live pages — with its body, media and
// provenance. A full preview keeps its rebuild semantics. Memory store.
import assert from 'node:assert/strict';
import { copyFile, cp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { openDatabase } from '../../dist/publish/db.js';
import { canonicalBytes, digestBytes } from '../../dist/shared/canonical.js';
import { codeReleaseId, liveRefRecord, newSiteReleaseId } from '../../dist/publish/records.js';
import { REPO, cleanupAll, dbIn, helpPage, live, open, questionsPage, readJson, setup, writeContent } from './helpers.js';

after(cleanupAll);

const KEY_JPG = path.join(REPO, 'test', 'fixtures', 'content', 'f10', 'outside', 'key.jpg');

async function previewState(store) {
  const ref = await readJson(store, 'refs/preview.json');
  const sr = await readJson(store, `preview/site-releases/${ref.site_release}.json`);
  const cr = await readJson(store, `preview/content-releases/${sr.content_release}.json`);
  return { ref, sr, cr };
}

// page_id → { path, body, media } of a content release.
const byPage = (cr) => Object.fromEntries(Object.entries(cr.entries).map(([p, e]) => [e.page_id, { path: p, body: e.body, media: e.media }]));

// Every body and media object of a preview content release resolves under preview/ (no double prefix).
async function assertResolves(store, cr) {
  for (const [p, e] of Object.entries(cr.entries)) {
    const blob = await store.get(`preview/blobs/sha256/${e.body.slice(7)}`);
    assert.equal(blob.status, 'ok', `${p} body`);
    assert.equal(digestBytes(blob.body), e.body, `${p} body bytes`);
    for (const key of e.media) {
      assert.match(key, /^preview\/media\/[0-9a-f]{64}\.[a-z]+$/, `${p} media key ${key}`);
      assert.equal((await store.get(key)).status, 'ok', `${p} media ${key}`);
    }
  }
}

// A help page (preview-only by default) with its own image, so its media differ from home's.
async function helpWithImage(ws, text, pagePath = '/help') {
  await copyFile(KEY_JPG, path.join(ws, 'content', 'images', 'key.jpg'));
  await writeContent(ws, 'help.md', `${helpPage(text, pagePath)}\n![A key](./images/key.jpg)\n`);
}

const editHome = (ws, title) => writeContent(ws, 'index.md', `---\nid: home\npath: /\ntitle: ${title}\n---\n\n# ${title}\n\nThis is an ordinary paragraph with [a link](/questions).\n\n\`\`\`component\nname: hero\ntitle: Learn at your own pace\ndescription: Short lessons and clear explanations.\nimage:\n  src: ./images/road.jpg\n  alt: A road through the countryside\n\`\`\`\n`);

// Live: home + questions. Full preview: questions edited (unpublished edit of a live page) and
// help with an image (an unpublished page, absent from live).
async function previewWithDrafts() {
  const ctx = await setup();
  const { ws, publisher } = ctx;
  assert.ok(['committed', 'done'].includes((await publisher.publish({ pages: ['home', 'questions'] })).state));
  await writeContent(ws, 'questions.md', questionsPage('Draft answer.'));
  await helpWithImage(ws, 'Draft help.');
  const full = await publisher.preview({});
  assert.equal(full.state, 'done', JSON.stringify(full));
  return { ...ctx, full };
}

test('REGRESSION: a selected-page update keeps unrelated unpublished pages and unpublished edits with identical body/media', async () => {
  const { ws, store, publisher, full } = await previewWithDrafts();
  const before = await previewState(store);
  const liveBefore = await store.get('refs/live.json');
  const keptBefore = byPage(before.cr);
  assert.ok(keptBefore.help && keptBefore.help.media.length > 0, 'help is an unpublished page with media');

  await editHome(ws, 'Welcome, edited');
  const update = await publisher.preview({ pages: ['home'] });
  assert.equal(update.state, 'done', JSON.stringify(update));
  const after = await previewState(store);
  const pages = byPage(after.cr);
  assert.deepEqual(Object.keys(after.cr.entries).sort(), ['/', '/help', '/questions']);
  assert.deepEqual(pages.help, keptBefore.help, 'unpublished page kept: same path, body and media');
  assert.deepEqual(pages.questions, keptBefore.questions, 'unpublished edit of a live page kept (not reverted to live)');
  assert.notEqual(pages.home.body, keptBefore.home.body, 'the selected page is replaced');
  await assertResolves(store, after.cr);
  assert.equal(after.sr.parent, full.siteRelease);
  assert.equal(after.sr.preview_update, 'selected');
  assert.equal(after.sr.retained_from, full.siteRelease);
  assert.deepEqual(after.sr.operation.pages, ['home'], 'only the prepared page is recorded as prepared');
  const liveAfter = await store.get('refs/live.json');
  assert.equal(liveAfter.token, liveBefore.token, 'live untouched');
  publisher.close();
});

test('no prior preview: a selected-page preview is live entries plus the selected pages (unchanged rule)', async () => {
  const { ws, store, publisher } = await setup();
  await publisher.publish({ pages: ['home', 'questions'] });
  const liveState = await live(store);
  await helpWithImage(ws, 'First draft.');
  const result = await publisher.preview({ pages: ['help'] });
  assert.equal(result.state, 'done', JSON.stringify(result));
  const { sr, cr } = await previewState(store);
  assert.deepEqual(Object.keys(cr.entries).sort(), ['/', '/help', '/questions']);
  assert.equal(cr.entries['/questions'].body, liveState.cr.entries['/questions'].body);
  assert.equal(sr.preview_update, 'selected');
  assert.equal(sr.retained_from, undefined);
  await assertResolves(store, cr);
  publisher.close();
});

test('provenance: kept entries name the operation that prepared them, carried across updates; the full preview stays a rebuild', async () => {
  const { ws, store, publisher, full } = await previewWithDrafts();
  await editHome(ws, 'Home two');
  const first = await publisher.preview({ pages: ['home'] });
  await writeContent(ws, 'questions.md', questionsPage('Second draft answer.'));
  const second = await publisher.preview({ pages: ['questions'] });
  assert.equal(second.state, 'done');
  const db = openDatabase(dbIn(ws));
  const intent = db.loadIntent(second.operationId);
  db.close();
  const retained = Object.fromEntries(intent.retained.map((r) => [r.page_id, r]));
  assert.deepEqual(Object.keys(retained).sort(), ['help', 'home']);
  assert.deepEqual(retained.help.prepared_by, { operation: full.operationId, site_release: full.siteRelease }, 'help was prepared by the full preview, not by later updates');
  assert.deepEqual(retained.home.prepared_by, { operation: first.operationId, site_release: first.siteRelease });
  assert.equal(retained.help.from, first.siteRelease);
  assert.deepEqual(intent.pages, ['questions']);
  const version = await publisher.previewVersion();
  assert.deepEqual(version.pages, ['questions'], 'previewVersion lists only the prepared pages');

  // Full preview: a rebuild from live + every current page; it drops what no source has.
  await rm(path.join(ws, 'content', 'help.md'));
  const rebuild = await publisher.preview({});
  assert.equal(rebuild.state, 'done');
  const { sr, cr } = await previewState(store);
  assert.equal(sr.preview_update, undefined);
  assert.deepEqual(Object.keys(cr.entries).sort(), ['/', '/questions']);
  publisher.close();
});

test('alias move removes the old path; collisions with unpublished preview pages and live pages fail clearly', async () => {
  const { ws, store, publisher } = await previewWithDrafts();
  // Move help (preview-only) to /support: no duplicate, the old path is gone.
  await helpWithImage(ws, 'Draft help.', '/support');
  const moved = await publisher.preview({ pages: ['help'] });
  assert.equal(moved.state, 'done', JSON.stringify(moved));
  let { cr } = await previewState(store);
  assert.deepEqual(Object.keys(cr.entries).sort(), ['/', '/questions', '/support']);
  assert.equal(Object.values(cr.entries).filter((e) => e.page_id === 'help').length, 1);

  // questions tries to take /support, held by the unpublished preview page help.
  const before = await store.get('refs/preview.json');
  await writeContent(ws, 'questions.md', questionsPage('Moved.').replace('path: /questions', 'path: /support'));
  await helpWithImage(ws, 'Draft help.', '/support'); // help still at /support in its source too
  const taken = await publisher.preview({ pages: ['questions'] }).catch((e) => e);
  // The content index refuses two pages on one path before the publisher composes anything.
  assert.equal(taken.state, 'failed');
  assert.ok(['PUBLISH_PATH_TAKEN', 'PUBLISH_CONTENT_INVALID'].includes(taken.code), taken.code);
  assert.equal((await store.get('refs/preview.json')).token, before.token, 'preview unchanged');

  // A collision only the preview knows of: help's source moves back to /help, but the preview
  // still holds help at /support; questions now takes /support.
  await helpWithImage(ws, 'Draft help.');
  const collide = await publisher.preview({ pages: ['questions'] });
  assert.equal(collide.state, 'failed');
  assert.equal(collide.code, 'PUBLISH_PATH_TAKEN');
  assert.match(collide.message, /unpublished preview page "help"/);
  assert.equal((await store.get('refs/preview.json')).token, before.token, 'preview unchanged');
  // Deliberate fix: update both pages together.
  const both = await publisher.preview({ pages: ['questions', 'help'] });
  assert.equal(both.state, 'done', JSON.stringify(both));
  ({ cr } = await previewState(store));
  assert.equal(cr.entries['/support'].page_id, 'questions');
  assert.equal(cr.entries['/help'].page_id, 'help');
  publisher.close();
});

test('live removal: a live copy follows live (no resurrection); an unpublished edit under a changed live page is refused, never guessed', async () => {
  const { ws, store, publisher } = await setup();
  await publisher.publish({ pages: ['home', 'questions', 'help'] });
  await publisher.preview({}); // every page equals live
  // help is unpublished from live; its preview entry was only a copy of live.
  assert.ok(['committed', 'done'].includes((await publisher.unpublish({ pages: ['help'] })).state));
  await editHome(ws, 'Home after unpublish');
  const update = await publisher.preview({ pages: ['home'] });
  assert.equal(update.state, 'done', JSON.stringify(update));
  let { cr } = await previewState(store);
  assert.deepEqual(Object.keys(cr.entries).sort(), ['/', '/questions'], 'unpublished page not resurrected');

  // questions has an unpublished edit in the preview, then live unpublishes questions.
  await writeContent(ws, 'questions.md', questionsPage('Preview-only edit.'));
  assert.equal((await publisher.preview({ pages: ['questions'] })).state, 'done');
  const before = await store.get('refs/preview.json');
  assert.ok(['committed', 'done'].includes((await publisher.unpublish({ pages: ['questions'] })).state));
  await editHome(ws, 'Home again');
  const refused = await publisher.preview({ pages: ['home'] });
  assert.equal(refused.state, 'failed');
  assert.equal(refused.code, 'PUBLISH_PREVIEW_RECONCILE');
  assert.match(refused.message, /Page "questions" changed on live \(unpublished\)/);
  assert.match(refused.message, /Include "questions" in this update/);
  assert.equal((await store.get('refs/preview.json')).token, before.token, 'preview unchanged');
  // The actionable path: include it (prepared again from its source).
  const retry = await publisher.preview({ pages: ['home', 'questions'] });
  assert.equal(retry.state, 'done', JSON.stringify(retry));
  ({ cr } = await previewState(store));
  assert.ok(cr.entries['/questions']);
  publisher.close();
});

test('independent live change: published from the preview → follows live; another live version under an edit → refused', async () => {
  const { ws, store, publisher } = await previewWithDrafts();
  const preview = (await previewState(store)).ref.site_release;
  // The previewed questions edit is published (reviewed): live now equals the preview entry.
  assert.ok(['committed', 'done'].includes((await publisher.publish({ pages: ['questions'], expect: { preview } })).state));
  await editHome(ws, 'Home three');
  assert.equal((await publisher.preview({ pages: ['home'] })).state, 'done');
  // Preview edit of questions, then live gets ANOTHER version of questions (published directly).
  await writeContent(ws, 'questions.md', questionsPage('Preview edit B.'));
  assert.equal((await publisher.preview({ pages: ['questions'] })).state, 'done');
  await writeContent(ws, 'questions.md', questionsPage('Live version C.'));
  assert.ok(['committed', 'done'].includes((await publisher.publish({ pages: ['questions'] })).state));
  await writeContent(ws, 'questions.md', questionsPage('Preview edit B.'));
  const refused = await publisher.preview({ pages: ['home'] });
  assert.equal(refused.code, 'PUBLISH_PREVIEW_RECONCILE');
  assert.match(refused.message, /now another version at \/questions/);
  publisher.close();
});

test('pages no longer in any source are not kept (recorded and reported)', async () => {
  const { ws, store, publisher } = await previewWithDrafts();
  const pinnedBase = (await previewState(store)).ref.site_release; // read before this update pins its content root
  await rm(path.join(ws, 'content', 'help.md'));
  await editHome(ws, 'Home four');
  const update = await publisher.preview({ pages: ['home'], pinnedBase });
  assert.equal(update.state, 'done');
  assert.match(update.message, /no longer in any source were not kept[^]*help/);
  const { cr } = await previewState(store);
  assert.deepEqual(Object.keys(cr.entries).sort(), ['/', '/questions']);
  publisher.close();
});

// A base preview this state database did not commit (another server's, a restored database's) is verified
// object by object; one it committed is trusted (fast preview, E2: its operation wrote or verified them all).
test('missing or altered kept objects of a base another database committed: PUBLISH_PREVIEW_OBJECT_MISSING, the preview pointer does not move', async () => {
  const { ws, store, publisher } = await previewWithDrafts();
  const { cr } = await previewState(store);
  const helpMedia = cr.entries['/help'].media[0];
  const questionsBlob = `preview/blobs/sha256/${cr.entries['/questions'].body.slice(7)}`;
  publisher.close();
  for (const [key, mode] of [[helpMedia, 'missing'], [questionsBlob, 'altered']]) {
    const view = {
      kind: store.kind,
      get: async (k) => {
        if (k !== key) return store.get(k);
        if (mode === 'missing') return { status: 'missing' };
        const real = await store.get(k);
        return { ...real, body: Buffer.concat([real.body, Buffer.from('x')]) };
      },
      putCreateOnly: (...a) => store.putCreateOnly(...a),
      putIfMatch: (...a) => store.putIfMatch(...a),
    };
    const other = await open(ws, view, { dbPath: dbIn(ws, `other-${mode}.sqlite`) });
    const before = await store.get('refs/preview.json');
    await editHome(ws, `Home ${mode}`);
    const result = await other.preview({ pages: ['home'] });
    assert.equal(result.state, 'failed', mode);
    assert.equal(result.code, 'PUBLISH_PREVIEW_OBJECT_MISSING', mode);
    assert.ok(result.message.includes(key), mode);
    assert.equal((await store.get('refs/preview.json')).token, before.token, `${mode}: preview unchanged`);
    other.close();
  }
});

test('a base preview this database committed is trusted: its kept objects are not read again, and the kept entries are unchanged', async () => {
  const { ws, store, publisher } = await previewWithDrafts();
  const before = await previewState(store);
  const reads = [];
  publisher.close();
  const counting = { kind: store.kind, get: (k) => (reads.push(k), store.get(k)), putCreateOnly: (...a) => store.putCreateOnly(...a), putIfMatch: (...a) => store.putIfMatch(...a) };
  const same = await open(ws, counting);
  await editHome(ws, 'Home trusted');
  const result = await same.preview({ pages: ['home'] });
  same.close();
  assert.equal(result.state, 'done', JSON.stringify(result));
  const after = await previewState(store);
  for (const page of ['/help', '/questions']) assert.deepEqual(after.cr.entries[page], before.cr.entries[page], `${page} kept as it was`);
  const keptKeys = ['/help', '/questions'].flatMap((page) => [`preview/blobs/sha256/${before.cr.entries[page].body.slice(7)}`, ...before.cr.entries[page].media]);
  assert.deepEqual(reads.filter((key) => keptKeys.includes(key)), [], 'no kept object was read');
  await assertResolves(store, after.cr);
});

test('failed upload of a prepared page: nothing committed; the retry keeps every other page', async () => {
  const { ws, store, publisher } = await previewWithDrafts();
  const before = await previewState(store);
  await editHome(ws, 'Home upload failure');
  store.injectFault({ op: 'putCreateOnly', key: /^preview\/blobs\//, when: 'before', kind: 'unavailable' });
  const failed = await publisher.preview({ pages: ['home'] });
  store.clearFaults();
  assert.equal(failed.state, 'failed');
  assert.equal(failed.code, 'PUBLISH_STORE_FAILED');
  assert.equal((await previewState(store)).ref.site_release, before.ref.site_release);
  const retry = await publisher.preview({ pages: ['home'] });
  assert.equal(retry.state, 'done');
  const pages = byPage((await previewState(store)).cr);
  assert.deepEqual(pages.help, byPage(before.cr).help);
  assert.deepEqual(pages.questions, byPage(before.cr).questions);
  publisher.close();
});

test('code compatibility: kept pages are checked against changed live code; an incompatible pair is refused', async () => {
  const { ws, store, publisher } = await setup();
  await publisher.publish({ pages: ['home'] });
  await writeFile(path.join(ws, 'content', 'lesson.md'), await readFile(path.join(REPO, 'test/fixtures/content/lesson/content/lesson.md'), 'utf8'));
  await writeFile(path.join(ws, 'content', 'other.md'), '---\nid: other\npath: /other\ntitle: Other\n---\n\n# Other\n');
  await copyFile(path.join(REPO, 'test/fixtures/content/lesson/content/images/road.jpg'), path.join(ws, 'content', 'images', 'road.jpg'));
  assert.equal((await publisher.preview({ pages: ['lesson'] })).state, 'done'); // preview-only lesson page
  const before = await store.get('refs/preview.json');
  await installCodeWithout(store, 'lesson'); // live code no longer declares `lesson`
  await editHome(ws, 'Home with other code');
  const refused = await publisher.preview({ pages: ['home'] });
  assert.equal(refused.state, 'failed');
  assert.equal(refused.code, 'INCOMPATIBLE_HTML_CONTRACT');
  assert.match(refused.message, /Pages kept from preview .* cannot be shown with the current live code[^]*lesson/);
  assert.equal((await store.get('refs/preview.json')).token, before.token, 'no broken preview pointer');
  publisher.close();
});

test('two selected updates from the same preview: the loser rebases and both changes are kept', async () => {
  const { ws, store, publisher: a } = await previewWithDrafts();
  let raced = false;
  const b = await open(ws, store, {
    dbPath: dbIn(ws, 'second.sqlite'),
    hooks: {
      beforeCas: async () => {
        if (raced) return;
        raced = true;
        await editHome(ws, 'Home by A');
        assert.equal((await a.preview({ pages: ['home'] })).state, 'done');
      },
    },
  });
  const homeA = async () => byPage((await previewState(store)).cr).home;
  await helpWithImage(ws, 'Help by B.');
  const result = await b.preview({ pages: ['help'] });
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.ok(b.history(result.operationId).some((h) => h.state === 'rebasing'));
  const { cr, sr } = await previewState(store);
  const pages = byPage(cr);
  assert.match((await store.get(`preview/blobs/sha256/${pages.home.body.slice(7)}`)).body.toString(), /Home by A/);
  assert.match((await store.get(`preview/blobs/sha256/${pages.help.body.slice(7)}`)).body.toString(), /Help by B/);
  assert.ok(pages.questions);
  assert.equal(sr.retained_from, sr.parent, 'rebased onto the winner');
  assert.deepEqual(await homeA(), pages.home);
  await assertResolves(store, cr);
  a.close();
  b.close();
});

test('two selected updates of the SAME page: the loser ends in conflict, the winner stays; a deliberate retry works', async () => {
  const { ws, store, publisher: a } = await previewWithDrafts();
  let raced = false;
  const b = await open(ws, store, {
    dbPath: dbIn(ws, 'second.sqlite'),
    hooks: {
      beforeCas: async () => {
        if (raced) return;
        raced = true;
        await editHome(ws, 'Home by A');
        assert.equal((await a.preview({ pages: ['home'] })).state, 'done');
      },
    },
  });
  await editHome(ws, 'Home by B');
  const result = await b.preview({ pages: ['home'] });
  assert.equal(result.state, 'conflict');
  assert.equal(result.code, 'PUBLISH_CONFLICT');
  assert.match(result.message, /Page "home" changed in the preview/);
  const winner = await previewState(store);
  assert.match((await store.get(`preview/blobs/sha256/${winner.cr.entries['/'].body.slice(7)}`)).body.toString(), /Home by A/);
  // Retry (the source now says "Home by A" is replaced again by B's edit).
  await editHome(ws, 'Home by B');
  const retry = await b.preview({ pages: ['home'] });
  assert.equal(retry.state, 'done');
  const now = await previewState(store);
  assert.match((await store.get(`preview/blobs/sha256/${now.cr.entries['/'].body.slice(7)}`)).body.toString(), /Home by B/);
  assert.ok(now.cr.entries['/help']);
  a.close();
  b.close();
});

test('concurrent full preview: a full preview never undoes a selected update committed meanwhile (conflict); a selected update rebases onto a full preview', async () => {
  const { ws, store, publisher: a } = await previewWithDrafts();
  // Full preview loses to a selected update.
  let raced = false;
  const full = await open(ws, store, {
    dbPath: dbIn(ws, 'full.sqlite'),
    hooks: {
      beforeCas: async () => {
        if (raced) return;
        raced = true;
        await editHome(ws, 'Home selected meanwhile');
        assert.equal((await a.preview({ pages: ['home'] })).state, 'done');
      },
    },
  });
  const winner = (await previewState(store)).ref.site_release;
  const lost = await full.preview({});
  assert.equal(lost.state, 'conflict');
  assert.match(lost.message, /selected-page preview update .* was saved while this full preview was prepared/);
  assert.notEqual((await previewState(store)).ref.site_release, winner, 'the selected update is the current preview');
  assert.equal((await previewState(store)).sr.preview_update, 'selected');
  const again = await full.preview({});
  assert.equal(again.state, 'done', 'a deliberate retry of the full preview works');
  full.close();

  // A selected update loses to a full preview: it rebases on top of it.
  let raced2 = false;
  const sel = await open(ws, store, {
    dbPath: dbIn(ws, 'sel.sqlite'),
    hooks: {
      beforeCas: async () => {
        if (raced2) return;
        raced2 = true;
        assert.equal((await a.preview({})).state, 'done');
      },
    },
  });
  await writeContent(ws, 'questions.md', questionsPage('Selected over full.'));
  const rebased = await sel.preview({ pages: ['questions'] });
  assert.equal(rebased.state, 'done', JSON.stringify(rebased));
  const { cr } = await previewState(store);
  assert.match((await store.get(`preview/blobs/sha256/${cr.entries['/questions'].body.slice(7)}`)).body.toString(), /Selected over full/);
  assert.ok(cr.entries['/help']);
  sel.close();
  a.close();
});

test('concurrent live publication and code change: preview-only operations never write live; the selected update commits on its own base', async () => {
  const { ws, store, publisher: a } = await previewWithDrafts();
  let step = 0;
  let newCode = null;
  const b = await open(ws, store, {
    dbPath: dbIn(ws, 'second.sqlite'),
    hooks: {
      beforeCas: async (intent) => {
        if (intent.channel !== 'preview' || step++ > 0) return;
        const preview = (await previewState(store)).ref.site_release;
        assert.ok(['committed', 'done'].includes((await a.publish({ pages: ['questions'], expect: { preview } })).state));
        assert.ok(['committed', 'done'].includes((await a.unpublish({ pages: ['home'] })).state));
        newCode = await installCodeWithout(store, 'lesson'); // a code change on live meanwhile
      },
    },
  });
  const liveTokens = [];
  await helpWithImage(ws, 'Help during live changes.');
  const before = await live(store);
  const result = await b.preview({ pages: ['help'] });
  assert.equal(result.state, 'done', JSON.stringify(result));
  liveTokens.push((await live(store)).ref.generation);
  assert.equal(liveTokens[0], before.ref.generation + 3, 'only the live operations moved live');
  const { cr, sr } = await previewState(store);
  assert.equal(sr.live_site_release, before.ref.site_release, 'the preview records the live release it read');
  assert.equal(sr.code_release, before.sr.code_release, 'and pairs its content with the code it read (publication of it then meets PUBLISH_CODE_CHANGED)');
  const stale = await a.publish({ pages: ['help'], expect: { preview: result.siteRelease } });
  assert.equal(stale.code, 'PUBLISH_CODE_CHANGED');
  assert.ok(cr.entries['/help']);
  // The next update reconciles with the new live: home was unpublished and its preview entry was a live copy.
  await writeContent(ws, 'questions.md', questionsPage('Draft answer.'));
  const next = await b.preview({ pages: ['help'] });
  assert.equal(next.state, 'done', JSON.stringify(next));
  assert.equal((await previewState(store)).cr.entries['/'], undefined, 'home follows live (unpublished): not resurrected');
  assert.equal((await previewState(store)).sr.code_release, newCode, 'the next update names the current live code');
  a.close();
  b.close();
});

test('crash before and after the preview CAS: no partial preview; recovery commits the same selection or fails safely', async () => {
  // Crash after the CAS was prepared (commit_pending, CAS not sent): recover resends the identical CAS.
  {
    const { ws, store, publisher } = await previewWithDrafts();
    publisher.close();
    const crashing = await open(ws, store, { hooks: { beforeCas: () => { throw new Error('crash'); } } });
    await editHome(ws, 'Home crash before CAS');
    await assert.rejects(crashing.preview({ pages: ['home'] }), /crash/);
    const pointer = (await previewState(store)).ref.site_release;
    crashing.close();
    const fresh = await open(ws, store);
    const report = await fresh.recover();
    const op = report.operations.find((o) => o.kind === 'preview');
    assert.equal(op.state, 'done');
    const { ref, cr, sr } = await previewState(store);
    assert.notEqual(ref.site_release, pointer);
    assert.equal(sr.retained_from, pointer);
    assert.ok(cr.entries['/help'] && cr.entries['/questions']);
    fresh.close();
  }
  // Crash before commit_pending (after preparation): recover marks it failed; the preview is unchanged.
  {
    const { ws, store, publisher } = await previewWithDrafts();
    publisher.close();
    const crashing = await open(ws, store, { hooks: { afterPrepared: () => { throw new Error('crash'); } } });
    await editHome(ws, 'Home crash after prepared');
    const before = await store.get('refs/preview.json');
    await assert.rejects(crashing.preview({ pages: ['home'] }), /crash/);
    crashing.close();
    const fresh = await open(ws, store);
    const report = await fresh.recover();
    assert.equal(report.operations.find((o) => o.kind === 'preview').code, 'PUBLISH_INTERRUPTED');
    assert.equal((await store.get('refs/preview.json')).token, before.token);
    const retry = await fresh.preview({ pages: ['home'] });
    assert.equal(retry.state, 'done');
    fresh.close();
  }
  // Crash before the CAS, another update commits, then recovery: the stored selection is composed
  // again on the new preview (both kept), never overwriting the newer update.
  {
    const { ws, store, publisher } = await previewWithDrafts();
    publisher.close();
    const crashing = await open(ws, store, { dbPath: dbIn(ws, 'crash.sqlite'), hooks: { beforeCas: () => { throw new Error('crash'); } } });
    await helpWithImage(ws, 'Help from the crashed update.');
    await assert.rejects(crashing.preview({ pages: ['help'] }), /crash/);
    crashing.close();
    const other = await open(ws, store, { dbPath: dbIn(ws, 'other.sqlite') });
    await editHome(ws, 'Home committed meanwhile');
    assert.equal((await other.preview({ pages: ['home'] })).state, 'done');
    other.close();
    const recovering = await open(ws, store, { dbPath: dbIn(ws, 'crash.sqlite') });
    const report = await recovering.recover();
    assert.equal(report.operations.find((o) => o.kind === 'preview').state, 'done');
    const { cr } = await previewState(store);
    assert.match((await store.get(`preview/blobs/sha256/${cr.entries['/'].body.slice(7)}`)).body.toString(), /Home committed meanwhile/);
    assert.match((await store.get(`preview/blobs/sha256/${cr.entries['/help'].body.slice(7)}`)).body.toString(), /crashed update/);
    recovering.close();
  }
  // Crash right after the CAS: recovery completes it (the committed preview is not rebuilt).
  {
    const { ws, store, publisher } = await previewWithDrafts();
    publisher.close();
    const crashing = await open(ws, store, { hooks: { afterCas: () => { throw new Error('crash'); } } });
    await editHome(ws, 'Home crash after CAS');
    await assert.rejects(crashing.preview({ pages: ['home'] }), /crash/);
    const committed = (await previewState(store)).ref.site_release;
    crashing.close();
    const fresh = await open(ws, store);
    const report = await fresh.recover();
    assert.equal(report.operations.find((o) => o.kind === 'preview').state, 'done');
    assert.equal((await previewState(store)).ref.site_release, committed);
    fresh.close();
  }
});

test('publication boundaries: publishing the reviewed selected page changes only it; kept pages are not published or purged', async () => {
  const { ws, store, publisher } = await previewWithDrafts();
  const liveBefore = await live(store);
  await editHome(ws, 'Home to publish');
  const update = await publisher.preview({ pages: ['home'] });
  const published = await publisher.publish({ pages: ['home'], expect: { preview: update.siteRelease } });
  assert.ok(['committed', 'done'].includes(published.state), JSON.stringify(published));
  const liveAfter = await live(store);
  assert.deepEqual(Object.keys(liveAfter.cr.entries).sort(), ['/', '/questions']);
  assert.equal(liveAfter.cr.entries['/questions'].body, liveBefore.cr.entries['/questions'].body, 'the unpublished questions edit stays unpublished');
  assert.equal(liveAfter.cr.entries['/help'], undefined, 'the unpublished help page stays unpublished');
  const db = openDatabase(dbIn(ws));
  const intent = db.loadIntent(published.operationId);
  db.close();
  assert.deepEqual(intent.invalidation.urls, ['/'], 'purge paths: only the published page');
  // A kept page whose source changed since it was prepared cannot be published from this review.
  await helpWithImage(ws, 'Help changed after the preview.');
  const notReviewed = await publisher.publish({ pages: ['help'], expect: { preview: update.siteRelease } });
  assert.equal(notReviewed.state, 'failed');
  assert.ok(['PUBLISH_NOT_PREVIEWED', 'PUBLISH_PREVIEW_CHANGED'].includes(notReviewed.code), notReviewed.code);
  assert.match(notReviewed.message, /did not prepare it/);
  publisher.close();
});

// Makes live point at a copy of the current code release whose descriptor lacks `component`.
async function installCodeWithout(store, component) {
  const current = await live(store);
  const code = await readJson(store, `code-releases/${current.sr.code_release}.json`);
  const descriptor = await readJson(store, `code/${current.sr.code_release}/components/components.json`);
  delete descriptor.components[component];
  const descriptorBytes = Buffer.from(`${JSON.stringify(descriptor, null, 2)}\n`);
  const files = {};
  for (const [file, digest] of Object.entries(code.files)) {
    if (file.startsWith(`components/${component}/`)) continue;
    files[file] = file === 'components/components.json' ? digestBytes(descriptorBytes) : digest;
  }
  const record = { ...code, files };
  const cdId = codeReleaseId(record);
  for (const file of Object.keys(files)) {
    const bytes = file === 'components/components.json' ? descriptorBytes : (await store.get(`code/${current.sr.code_release}/${file}`)).body;
    await store.putCreateOnly(`code/${cdId}/${file}`, bytes, 'application/octet-stream');
  }
  await store.putCreateOnly(`code-releases/${cdId}.json`, canonicalBytes(record), 'application/json');
  const srId = newSiteReleaseId();
  await store.putCreateOnly(`site-releases/${srId}.json`, canonicalBytes({ ...current.sr, code_release: cdId, parent: current.ref.site_release, operation: { id: 'op_other_code', kind: 'code_release', pages: [] } }), 'application/json');
  const ref = await store.get('refs/live.json');
  const next = liveRefRecord({ site: current.ref.site, generation: current.ref.generation + 1, siteRelease: srId, operation: 'op_other_code', committedAt: new Date().toISOString() });
  const cas = await store.putIfMatch('refs/live.json', canonicalBytes(next), ref.token, 'application/json');
  assert.equal(cas.status, 'ok');
  return cdId;
}

// A page created AFTER a losing update pinned its sources must
// survive that update's rebase (an older pin is no evidence that the page was deleted).
test('rebase: a page another update created after this update pinned its sources is kept', async () => {
  const { ws, store, publisher: a } = await setup();
  await rm(path.join(ws, 'content', 'help.md'), { force: true });
  await a.publish({ pages: ['home', 'questions'] });
  assert.equal((await a.preview({})).state, 'done');
  let raced = false;
  let winner = null;
  const b = await open(ws, store, {
    dbPath: dbIn(ws, 'second.sqlite'),
    hooks: {
      beforeCas: async () => {
        if (raced) return;
        raced = true;
        await writeContent(ws, 'help.md', helpPage('New page created after B pinned its sources'));
        winner = await a.preview({ pages: ['help'] });
        assert.equal(winner.state, 'done');
      },
    },
  });
  await writeContent(ws, 'questions.md', questionsPage('B updated questions'));
  const pinnedBase = (await readJson(store, 'refs/preview.json')).site_release; // read before B pins
  const result = await b.preview({ pages: ['questions'], pinnedBase });
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.ok(!/no longer in any source/.test(result.message ?? ''), result.message);
  const { cr, sr } = await previewState(store);
  assert.ok(cr.entries['/help'], 'the newer page survives the rebase');
  const winnerCr = await readJson(store, `preview/content-releases/${(await readJson(store, `preview/site-releases/${winner.siteRelease}.json`)).content_release}.json`);
  assert.deepEqual(cr.entries['/help'], winnerCr.entries['/help'], 'kept exactly as the winner committed it');
  assert.match((await store.get(`preview/blobs/sha256/${cr.entries['/questions'].body.slice(7)}`)).body.toString(), /B updated questions/);
  assert.equal(sr.retained_from, winner.siteRelease);
  const db = openDatabase(dbIn(ws, 'second.sqlite'));
  const intent = db.loadIntent(result.operationId);
  db.close();
  assert.deepEqual(intent.kept_newer, ['help']);
  assert.deepEqual(intent.dropped, []);
  assert.equal(intent.preview_pinned_base, (await readJson(store, `preview/site-releases/${winner.siteRelease}.json`)).parent, 'the pin is the preview read before the race');
  a.close();
  b.close();
});

// The delete case on a rebase: a page removed from the sources before this update pinned them,
// still present (unchanged) in the newer preview it rebases onto, is dropped as on a first compose.
test('rebase: a page removed from its source before the pin, unchanged in the newer preview, is still dropped', async () => {
  const { ws, store, publisher: a } = await previewWithDrafts(); // help: unpublished page with media
  const pinnedBase = (await previewState(store)).ref.site_release; // what B reads before it pins (A has not committed yet)
  // A pins its sources (help still exists) …
  let pinned;
  const aPinned = new Promise((resolve) => {
    pinned = resolve;
  });
  let release;
  const aMayCommit = new Promise((resolve) => {
    release = resolve;
  });
  a.close();
  const pa = await open(ws, store, { dbPath: dbIn(ws, 'a.sqlite'), hooks: { afterPin: async () => { pinned(); await aMayCommit; } } });
  await editHome(ws, 'Home by A');
  const aRun = pa.preview({ pages: ['home'] });
  await aPinned;
  // … then help is deleted and B pins (without help) and prepares questions; B waits before its CAS until A committed.
  await rm(path.join(ws, 'content', 'help.md'));
  await writeContent(ws, 'questions.md', questionsPage('B after the delete'));
  const pb = await open(ws, store, { dbPath: dbIn(ws, 'b.sqlite'), hooks: { beforeCas: async () => { release(); await aRun; } } });
  const result = await pb.preview({ pages: ['questions'], pinnedBase });
  assert.equal((await aRun).state, 'done');
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.ok(pb.history(result.operationId).some((h) => h.state === 'rebasing'), 'B rebased onto A');
  const { cr } = await previewState(store);
  assert.equal(cr.entries['/help'], undefined, 'removed from its source before B pinned, unchanged since: dropped');
  assert.match((await store.get(`preview/blobs/sha256/${cr.entries['/'].body.slice(7)}`)).body.toString(), /Home by A/, "A's change kept");
  assert.match(result.message, /no longer in any source were not kept[^]*help/);
  pa.close();
  pb.close();
});

// Configured sources materialise the content root BEFORE the publisher
// is opened, so a preview read inside publisher.preview() is no evidence about that root. The
// baseline must come from the caller, read before the pin (pinnedBase); without it nothing is
// dropped for being missing.
async function preopenedRace({ withPin }) {
  const { ws, store, publisher: a } = await setup();
  await rm(path.join(ws, 'content', 'help.md'), { force: true });
  await a.publish({ pages: ['home', 'questions'] });
  assert.equal((await a.preview({})).state, 'done');
  await writeContent(ws, 'questions.md', questionsPage('B update from its selected snapshot'));
  const pinnedBase = (await readJson(store, 'refs/preview.json')).site_release; // B reads it, then pins:
  const pinnedRoot = path.join(ws, 'older-pinned-content');
  await cp(path.join(ws, 'content'), pinnedRoot, { recursive: true });
  // A adds a page and commits while B is still opening its publisher.
  await writeContent(ws, 'help.md', helpPage('A newly added page'));
  assert.equal((await a.preview({ pages: ['help'] })).state, 'done');
  const winner = await readJson(store, 'refs/preview.json');
  const b = await open(ws, store, { contentRoot: pinnedRoot, dbPath: dbIn(ws, 'second.sqlite') });
  const result = await b.preview({ pages: ['questions'], ...(withPin ? { pinnedBase } : {}) });
  const { ref, sr, cr } = await previewState(store);
  a.close();
  b.close();
  return { result, ref, sr, cr, winner };
}

test('pre-opened content root (configured-source order): a page added after the pin survives, with and without the caller pin', async () => {
  for (const withPin of [true, false]) {
    const { result, sr, cr, winner } = await preopenedRace({ withPin });
    assert.equal(result.state, 'done', JSON.stringify(result));
    assert.ok(cr.entries['/help'], `withPin=${withPin}: the newer page survives`);
    assert.equal(sr.retained_from, winner.site_release, 'composed on the winner');
    assert.ok(!/no longer in any source/.test(result.message ?? ''), result.message);
  }
});

test('no pinnedBase from the caller: a page really removed from the sources is kept (the publisher cannot prove the removal)', async () => {
  const { ws, store, publisher } = await previewWithDrafts();
  await rm(path.join(ws, 'content', 'help.md'));
  await editHome(ws, 'Home without a pin');
  const update = await publisher.preview({ pages: ['home'] });
  assert.equal(update.state, 'done');
  assert.ok((await previewState(store)).cr.entries['/help'], 'kept (not resurrected: it was never live; it cannot be published while its source is gone)');
  const notPublishable = await publisher.publish({ pages: ['help'], expect: { preview: update.siteRelease } });
  assert.equal(notPublishable.code, 'PUBLISH_PAGE_NOT_FOUND');
  publisher.close();
});

test('pinnedBase must be a site release ID; one that is not an ancestor of the base gives no evidence', async () => {
  const { ws, store, publisher } = await previewWithDrafts();
  const bad = await publisher.preview({ pages: ['home'], pinnedBase: 'nope' });
  assert.equal(bad.code, 'PUBLISH_BAD_REQUEST');
  await rm(path.join(ws, 'content', 'help.md'));
  const unrelated = await publisher.preview({ pages: ['home'], pinnedBase: 'sr_00000000000000000000000000000000' });
  assert.equal(unrelated.state, 'done', JSON.stringify(unrelated));
  assert.ok((await previewState(store)).cr.entries['/help'], 'an unrelated pin proves nothing: kept');
  publisher.close();
});

test('crash before the CAS, a newer page added meanwhile, recovery: the stored pin is used and the newer page survives', async () => {
  const { ws, store, publisher: a } = await setup();
  await rm(path.join(ws, 'content', 'help.md'), { force: true });
  await a.publish({ pages: ['home', 'questions'] });
  assert.equal((await a.preview({})).state, 'done');
  const pinnedBase = (await readJson(store, 'refs/preview.json')).site_release;
  const crashing = await open(ws, store, { dbPath: dbIn(ws, 'crash.sqlite'), hooks: { beforeCas: () => { throw new Error('crash'); } } });
  await writeContent(ws, 'questions.md', questionsPage('B before the crash'));
  await assert.rejects(crashing.preview({ pages: ['questions'], pinnedBase }), /crash/);
  crashing.close();
  await writeContent(ws, 'help.md', helpPage('Added while B was down'));
  assert.equal((await a.preview({ pages: ['help'] })).state, 'done');
  await rm(path.join(ws, 'content', 'help.md')); // the working folder changes again; recovery must not re-read it
  const recovering = await open(ws, store, { dbPath: dbIn(ws, 'crash.sqlite') });
  const report = await recovering.recover();
  const op = report.operations.find((o) => o.kind === 'preview');
  assert.equal(op.state, 'done', JSON.stringify(op));
  const { cr } = await previewState(store);
  assert.ok(cr.entries['/help'], 'the newer page survives the recovery rebase');
  assert.match((await store.get(`preview/blobs/sha256/${cr.entries['/questions'].body.slice(7)}`)).body.toString(), /B before the crash/, 'the stored pinned entry is what commits');
  const db = openDatabase(dbIn(ws, 'crash.sqlite'));
  const intent = db.loadIntent(op.operationId);
  db.close();
  assert.equal(intent.preview_pinned_base, pinnedBase);
  assert.deepEqual(intent.kept_newer, ['help']);
  recovering.close();
  a.close();
});
