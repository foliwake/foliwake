// `authors.view` and `authors.viewMedia` through the real engine: a published site on the local store behind
// a proxy that adds 60 ms to every store request, and a google-drive-markdown source (`docs: read`) whose
// Google is a fake over loopback HTTPS that also waits 60 ms per request. One Google Docs document is shown
// as a page compiled with the live code, never stored: the store gets no write, the state folder no
// snapshot. Budgets: a view with the code already verified ≤ 1.5 s, a repeat of an unedited document ≤ 0.3 s
// (files.get and the Docs revisionId alone).
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { createCaller } from '../../dist/core/index.js';
import { viewDocument, viewImage } from '../../dist/core/authors/view.js';
import { SKIP_STORE } from '../acceptance/helpers.js';
import { DOC_MIME, PNG } from '../plugins/google-drive-markdown/helpers.js';
import { authorsViewSite, lessonDoc } from './authors-view-site.js';
import { asRole } from './helpers.js';

describe('authors.view: one Google Docs document as a page, never stored', { timeout: 600_000, skip: SKIP_STORE }, () => {
  let f;
  let s;
  let tree;
  let ids;
  let runtime;
  let seams;
  const site = () => f.coreSite();
  const view = (document, extra = {}) => viewDocument(runtime, site(), { site: s.site, document, ...extra }, seams);
  const googleHits = () => f.google.hits.filter((hit) => hit.host !== 'oauth2.googleapis.com').length;
  const lastDocsQuery = () => {
    const hit = f.google.hits.findLast((h) => h.host === 'docs.googleapis.com');
    return Object.fromEntries(new URL(hit.path, 'https://docs.googleapis.com').searchParams);
  };
  const writes = () => f.proxy.requests.filter((r) => r.method !== 'GET' && r.method !== 'HEAD').length;

  before(async () => {
    f = await authorsViewSite({ latencyMs: 60 });
    ({ s, tree, ids, runtime, seams } = f);
  });

  after(async () => {
    await f?.close();
  });

  test('a document is a page of the live code, with its problems, images by handle and nothing stored', async () => {
    const writesBefore = writes();
    const first = await view(ids.gestures);
    assert.equal(first.rendered, true, JSON.stringify(first.diagnostics));
    assert.equal(first.source, 'docs');
    assert.equal(first.revision, 'version:17');
    assert.deepEqual({ path: first.page.path, provisional: first.page.provisional }, { path: '/lessons/gestures/ru', provisional: true });
    assert.match(first.html, /<main>[\s\S]*Everybody stops\.[\s\S]*<\/main>/);
    assert.match(first.html, /data-foliwake-view/);
    assert.match(first.html, /<meta name="robots" content="noindex, nofollow">/);
    assert.match(first.html, new RegExp(`<meta name="foliwake:view" content="document=${ids.gestures}; revision=version:17; code=${first.code}">`));
    assert.match(first.html, new RegExp(`/code/${first.code}/`));
    assert.match(first.html, new RegExp(`/_foliwake/view/${ids.gestures}/media/view%3A`));
    assert.doesNotMatch(first.html, /googleusercontent|fixture-key/);
    assert.equal(first.media.length, 1);
    assert.equal(f.google.hits.filter((hit) => hit.host.endsWith('googleusercontent.com')).length, 0, 'no image download');
    assert.equal(writes(), writesBefore, 'no store write');
    assert.equal(existsSync(path.join(s.stateDir, 'sources', 'docs')), false, 'no snapshot');
  });

  const budgetTitle = 'budget: a view ≤ 1500 ms, an unedited repeat ≤ 300 ms with two Google requests (60 ms each)';
  test(budgetTitle, async (t0) => {
    const t = performance.now();
    const fresh = await view(ids.signs);
    const firstMs = performance.now() - t;
    assert.equal(fresh.cached, false);
    assert.ok(firstMs <= 1500, `first view ${Math.round(firstMs)} ms`);
    const hits = googleHits();
    const r = performance.now();
    const repeat = await view(ids.signs);
    const repeatMs = performance.now() - r;
    assert.equal(repeat.cached, true);
    assert.equal(repeat.html, fresh.html);
    assert.equal(googleHits() - hits, 2, 'files.get and documents.get of the revisionId');
    assert.deepEqual(lastDocsQuery(), { fields: 'revisionId' });
    assert.ok(repeatMs <= 300, `repeat ${Math.round(repeatMs)} ms`);
    t0.diagnostic(`first view ${Math.round(firstMs)} ms (${JSON.stringify(fresh.timings)}), repeat ${Math.round(repeatMs)} ms`);
    tree.files[ids.signs].version = '5';
    tree.files[ids.signs].doc = lessonDoc('Signs, edited.');
    const edited = await view(ids.signs);
    assert.equal(edited.cached, false);
    assert.match(edited.html, /Signs, edited\./);
  });

  test('an edit is a new page at once while the Drive version lags; no edit is cached; fresh forces', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const id = tree.add('settling/ru', { mimeType: DOC_MIME, version: '1', doc: lessonDoc('Before the edit.') });
    const first = await view(id);
    assert.equal(first.cached, false);
    t.mock.timers.tick(60_000);
    const settled = await view(id);
    assert.equal(settled.cached, true, 'a read a minute old is still the document');

    tree.files[id].doc = lessonDoc('After the edit.');
    const hits = googleHits();
    const edited = await view(id);
    assert.equal(edited.cached, false);
    assert.equal(edited.revision, 'version:1', 'Drive has not moved its version');
    assert.match(edited.html, /After the edit/);
    assert.equal(googleHits() - hits, 4, 'files.get, the revisionId, documents.get, the version again');

    const repeat = await view(id);
    assert.equal(repeat.cached, true);
    assert.equal(repeat.html, edited.html);

    tree.files[id].revisionId = 'a-new-id-for-the-same-content';
    const newId = await view(id);
    assert.equal(newId.cached, false, 'a new revisionId without an edit costs a read, never a stale page');
    assert.match(newId.html, /After the edit/);
    assert.notEqual(newId.media[0].handle, edited.media[0].handle, 'image handles follow the revisionId');

    tree.files[id].name = 'en';
    tree.files[id].version = '2';
    const renamed = await view(id);
    assert.equal(renamed.cached, false, 'a rename moves the Drive version: read again');
    assert.equal(renamed.page.path, '/lessons/settling/en');

    tree.files[id].doc = lessonDoc('Forced content read.');
    tree.files[id].revisionId = 'a-new-id-for-the-same-content';
    assert.equal((await view(id)).cached, true, 'the same revisionId keeps the rendering');
    const forced = await view(id, { fresh: true });
    assert.equal(forced.cached, false);
    assert.match(forced.html, /Forced content read/);
  });

  test('viewMedia serves the image of a fresh view; an unknown handle has expired', async () => {
    const answer = await view(ids.gestures);
    const image = await viewImage(runtime, site(), { document: ids.gestures, handle: answer.media[0].handle }, seams);
    assert.equal(image.mediaType, 'image/png');
    assert.deepEqual([...Buffer.from(image.bytes, 'base64')], [...PNG]);
    await assert.rejects(viewImage(runtime, site(), { document: ids.gestures, handle: 'view:nope' }, seams), (e) => e.coreError?.code === 'VIEW_MEDIA_UNKNOWN');
  });

  test('a document outside every source folder is not found', async () => {
    const outside = tree.add('../x', { mimeType: DOC_MIME, version: '1', doc: lessonDoc('x') });
    tree.files[outside].parents = ['anotherFolder0000000000'];
    await assert.rejects(view(outside), (e) => e.coreError?.code === 'VIEW_NOT_FOUND');
  });

  test('a grant of another organisation is FORBIDDEN, no grant UNAUTHORIZED', async () => {
    const input = { site: s.site, document: ids.gestures };
    await assert.rejects(createCaller(s.runtime, { grant: asRole('other', 'admin') }).authors.view(input), (e) => e.coreError?.code === 'FORBIDDEN');
    await assert.rejects(createCaller(s.runtime, { grant: null }).authors.view(input), (e) => e.coreError?.code === 'UNAUTHORIZED');
    await assert.rejects(createCaller(s.runtime, { grant: null }).authors.viewMedia({ ...input, handle: 'view:x' }), (e) => e.coreError?.code === 'UNAUTHORIZED');
  });
});
