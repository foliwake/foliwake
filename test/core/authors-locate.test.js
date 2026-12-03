// `authors.locate` and `authors.previewPage` (the author extension's status and Preview) through core on the
// local store: a document is found by its native ID and a page by its preview or live address; a page preview
// syncs that document alone and previews that page alone; two authors' page previews both land; the grant
// decides what is seen and done.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { createCaller } from '../../dist/core/index.js';
import { SKIP_STORE } from '../acceptance/helpers.js';
import { asRole, coreErrorOf } from './helpers.js';
import { pagesSite } from './pages-site.js';

/** A cli-push item's native ID is its page ID. */
const doc = (i) => `p00${i}`;

describe('core authors.locate and authors.previewPage', { timeout: 300_000, skip: SKIP_STORE }, () => {
  let s;
  const locate = (input, core = s.core) => core.authors.locate(input).then((answer) => answer.matches);
  const previewPage = async (input) => s.wait(await s.core.authors.previewPage({ site: s.site, ...input }));

  before(async () => {
    s = await pagesSite({ count: 6 });
  });
  after(async () => {
    await s?.close();
  });

  test('a synced document not previewed yet: its page, the source newer than the preview', async () => {
    const [match, ...more] = await locate({ document: doc(1) });
    assert.equal(more.length, 0);
    assert.equal(match.site, s.site);
    assert.deepEqual(match.page, { id: 'p001', path: '/lessons/p001', title: null });
    assert.deepEqual(match.source, { id: 'content', plugin: 'cli-push', kind: 'other', document: doc(1) });
    assert.equal(match.preview, null);
    assert.equal(match.differs, 'source');
    assert.deepEqual(match.access, { role: 'admin', preview: true, publish: true });
    assert.equal(match.previewUrl, 'http://lessons.preview.test/lessons/p001');
    assert.equal(match.viewUrl, null, 'only a Google Docs document has a view');
    assert.deepEqual(await locate({ document: 'nope' }), []);
  });

  test('previewPage syncs and previews that page alone; locate then shows it in the preview', async () => {
    const op = s.ok(await previewPage({ page: 'p001' }), 'page preview');
    assert.equal(op.kind, 'preview');
    const release = op.result.siteRelease;
    assert.match(release, /^sr_/);
    const [match] = await locate({ document: doc(1) });
    assert.equal(match.preview.release, release);
    assert.equal(match.heads.preview, release);
    assert.equal(match.page.title, 'Lesson 1');
    assert.equal(match.differs, 'preview', 'not live yet');
    const [other] = await locate({ document: doc(2) });
    assert.equal(other.preview, null, 'no other page was previewed');
  });

  test('a page by its preview or live address; another host finds nothing', async () => {
    const [byPreview] = await locate({ host: 'lessons.preview.test', path: '/lessons/p001/' });
    assert.equal(byPreview.page.id, 'p001');
    assert.equal(byPreview.source.document, doc(1));
    const preview = byPreview.heads.preview;
    s.ok(
      await s.wait(await s.core.channels.publish({ site: s.site, pages: ['p001'], expect: { preview } })),
      'publish',
    );
    const [byLive] = await locate({ host: 'lessons.live.test', path: '/lessons/p001' });
    assert.equal(byLive.page.id, 'p001');
    assert.equal(byLive.differs, 'none');
    assert.ok(byLive.live.release.startsWith('sr_'));
    assert.deepEqual(await locate({ host: 'elsewhere.example.org', path: '/lessons/p001' }), []);
  });

  test('an edit upstream: the source is newer; two page previews without expect both land', async () => {
    await s.push({ 1: 1 });
    assert.equal((await locate({ document: doc(1) }))[0].differs, 'source');
    const ops = await Promise.all(['p002', 'p003'].map((page) => previewPage({ page })));
    assert.deepEqual(
      ops.map((op) => op.state),
      ['succeeded', 'succeeded'],
      JSON.stringify(ops.map((op) => op.error)),
    );
    const stale = await previewPage({ page: 'p001', expect: { preview: ops[0].result.previousSiteRelease ?? null } });
    assert.equal(stale.state, 'failed');
    assert.equal(stale.error.code, 'PREVIEW_CHANGED');
  });

  test('the grant decides: another organisation sees nothing, may not preview; nor may a CI key', async () => {
    const stranger = createCaller(s.runtime, { grant: asRole('other', 'admin') });
    assert.deepEqual(await locate({ document: doc(1) }, stranger), []);
    assert.equal(
      (await coreErrorOf(stranger.authors.previewPage({ site: s.site, page: 'p001' }))).coreError.code,
      'FORBIDDEN',
    );
    const ci = createCaller(s.runtime, { grant: asRole('acme', 'ci') });
    assert.equal(
      (await coreErrorOf(ci.authors.previewPage({ site: s.site, page: 'p001' }))).coreError.code,
      'ROLE_FORBIDS',
    );
    const author = createCaller(s.runtime, { grant: asRole('acme', 'author') });
    assert.deepEqual((await locate({ document: doc(1) }, author))[0].access, {
      role: 'author',
      preview: true,
      publish: true,
    });
    const nobody = createCaller(s.runtime, { grant: null });
    assert.equal((await coreErrorOf(nobody.authors.locate({ document: doc(1) }))).coreError.code, 'UNAUTHORIZED');
  });
});
