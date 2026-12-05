// The Pages answers on a site the engine built (sources.push, channels.preview, channels.publish on the
// local store): edits fetched but not previewed are `edited`, a new preview makes them publishable, and
// a publication of a folder puts exactly the resolved pages live through the real publisher.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { SKIP_STORE } from '../acceptance/helpers.js';
import { pageId, pagesSite } from './pages-site.js';

const PAGES = 12;
const ids = (pages) => pages.map((page) => page.id);

describe('the Pages answers on a site the engine built', { timeout: 600_000, skip: SKIP_STORE }, () => {
  let s;

  const previewAll = async () => {
    const expect = { preview: await s.preview() };
    const op = await s.core.channels.preview({ site: s.site, pages: null, expect });
    return s.ok(await s.wait(op), 'preview').result.siteRelease;
  };

  before(async () => {
    s = await pagesSite({ count: PAGES, site: 'tree' });
    const preview = await previewAll();
    const pages = Array.from({ length: PAGES }, (_, i) => pageId(i));
    s.ok(await s.wait(await s.core.channels.publish({ site: s.site, pages, expect: { preview } })), 'publish all');
  });
  after(() => s?.close());

  test('everything live: nothing to publish, nothing edited', async () => {
    const tree = await s.core.pages.tree({ site: s.site, path: '/lessons' });
    assert.deepEqual([tree.folder.pages, tree.folder.toPublish, tree.folder.edited], [PAGES, 0, 0]);
    assert.equal(tree.editsKnown, true);
    assert.equal(tree.pages.length, PAGES);
  });

  test('an edit fetched but not previewed is edited; a new preview makes it publishable', async () => {
    await s.push({ 3: 1, 4: 1 });
    const waiting = await s.core.pages.list({ site: s.site, filter: 'edited' });
    assert.deepEqual(ids(waiting.pages), ['p003', 'p004']);
    assert.equal(waiting.pages[0].publishable, false);
    const preview = await previewAll();
    const tree = await s.core.pages.tree({ site: s.site, path: '/', preview });
    assert.deepEqual(ids(tree.attention.pages), ['p003', 'p004']);
    assert.deepEqual(
      tree.attention.pages.map((page) => [page.status, page.edited]),
      [
        ['changed', false],
        ['changed', false],
      ],
    );
  });

  test('a folder published with an exclusion: exactly the resolved pages go live', async () => {
    const preview = await s.preview();
    const select = { folders: ['/lessons'], exclude: ['p004'] };
    const changes = await s.core.channels.changes({ site: s.site, preview, select });
    assert.deepEqual(ids(changes.selected), ['p003']);
    const answer = await s.core.channels.publish({ site: s.site, select, expect: { preview } });
    assert.deepEqual(answer.selected, [{ id: 'p003', path: '/lessons/p003' }]);
    s.ok(await s.wait(answer), 'publish a folder');
    const after = await s.core.pages.list({ site: s.site, filter: 'toPublish' });
    assert.deepEqual(ids(after.pages), ['p004']);
  });
});
