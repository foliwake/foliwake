// Combined content root with the real publisher on
// a memory store: a one-folder site narrowed to two sources keeps its entries
// byte-identical (publish is a noop), publishing one source's page leaves the
// other source's live entries unchanged, ownership/isolation failures stop
// before preview/live change, remote sources need a selected snapshot.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { syncSource } from '../../dist/sources/coordinator.js';
import { readIdentityFile } from '../../dist/sources/identity.js';
const NO_PAGES = NO_PUBLISHED;
// The published pages of a memory store, as the CLI reads them from a bucket.
const storePages = (store) => async () => {
  const { ref, cr } = await live(store);
  return { heads: { live: { channel: 'live', site_release: ref.site_release, generation: ref.generation }, preview: null }, pages: Object.entries(cr.entries).map(([pagePath, entry]) => ({ page_id: entry.page_id, path: pagePath, channel: 'live', generation: ref.generation, current: true })) };
};
import { resolveContentRoot } from '../../dist/sources/snapshots.js';
import { cleanupAll, dbIn, live, setup, writes } from '../publish/helpers.js';
import { installPlugins, makeFolder, makeSite, registryOf, removeDir, tempDir, writeFixturePages , NO_PUBLISHED, pagesReader, markPublisherHistory } from './helpers.js';

let deployment;
let registry;
before(async () => {
  deployment = await tempDir('content-root-plugins');
  registry = await registryOf(await installPlugins(deployment));
});
after(async () => {
  await cleanupAll();
  await removeDir(deployment);
});

const NARROWED = [
  { id: 'content', plugin: 'local-markdown', owns: ['=/', '/help', '/questions'], settings: { root: './content' } },
  { id: 'guides', plugin: 'local-markdown', owns: ['/guides'], settings: { root: './guides' } },
];
// A different picture under the same file name.
const otherJpeg = async () => (await import('sharp')).default({ create: { width: 40, height: 20, channels: 3, background: '#c33' } }).jpeg().toBuffer();
const siteOf = (ws, sources) => ({ ...makeSite({ dir: ws, sources, registry }), dbPath: dbIn(ws) });

describe('combined content root with the publisher (memory store)', () => {
  test('one folder → two sources: same entries (noop); a guides page with the same native id publishes alone', async () => {
    const { ws, store, publisher } = await setup();
    const first = await publisher.publish({ pages: ['help', 'home', 'questions'], requestedBy: 'test' });
    assert.equal(first.state, 'committed', JSON.stringify(first));
    const before = await live(store);
    publisher.close();

    // The one-folder root is the folder itself, unchanged.
    const folder = await resolveContentRoot(siteOf(ws, [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }]), { registry, persistIdentity: false });
    assert.equal(folder.root, path.join(ws, 'content'));
    assert.equal(folder.sourceRoots, null);
    assert.equal(folder.layout, 'folder');

    // A second folder with the same native id (help) and the same image name, different bytes.
    await makeFolder(path.join(ws, 'guides'), [{ file: 'help.md', id: 'help', pagePath: '/guides/help', title: 'Guide', image: './images/road.jpg' }]);
    await writeFile(path.join(ws, 'guides', 'images', 'road.jpg'), await otherJpeg());
    const site = siteOf(ws, NARROWED);
    const combined = await resolveContentRoot(site, { registry, persistIdentity: true, publishedPages: storePages(store) });
    try {
      assert.equal(combined.layout, 'combined');
      assert.deepEqual(combined.sourceRoots, ['content', 'guides']);
      assert.deepEqual(await readFile(path.join(combined.root, 'content', 'index.md')), await readFile(path.join(ws, 'content', 'index.md')), 'no rewrite of the first source');
      const guidesHelp = (await readFile(path.join(combined.root, 'guides', 'help.md'), 'utf8')).split('\n')[1].slice(4);
      assert.match(guidesHelp, /^help-[0-9a-f]{12}$/, 'the live id help stays with content; guides gets a namespaced id');
      const state = await readIdentityFile(site.dbPath, site.id);
      assert.deepEqual(state.bindings.map((r) => [r.source, r.native_id, r.page_id, r.basis]), [['content', 'help', 'help', 'adopted-live'], ['content', 'home', 'home', 'adopted-live'], ['content', 'questions', 'questions', 'adopted-live'], ['guides', 'help', guidesHelp, 'qualified']]);
      assert.deepEqual(state.ledger.map((r) => [r.page_id, r.owner, r.state]), [['help', 'content', 'published'], [guidesHelp, 'guides', 'bound'], ['home', 'content', 'published'], ['questions', 'content', 'published']].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
      // A read-only command computes the same ids without writing.
      const readOnly = await resolveContentRoot(site, { registry, persistIdentity: false, publishedPages: storePages(store) });
      assert.equal(readOnly.provisional, false);
      assert.match(await readFile(path.join(readOnly.root, 'guides', 'help.md'), 'utf8'), new RegExp(`^---\\nid: ${guidesHelp}\\n`));
      await readOnly.dispose();

      const { createPublisher } = await import('../../dist/publish/index.js');
      const pub = await createPublisher({ store, dbPath: dbIn(ws), cwd: ws, contentRoot: combined.root, sourceRoots: combined.sourceRoots, settleDelayMs: 20 });
      const guidesHelpId = guidesHelp;
      try {
        const again = await pub.publish({ pages: ['help', 'home', 'questions'], requestedBy: 'test' });
        assert.equal(again.state, 'noop', 'identical source digests, bodies and media');
        const mark = store.log.length;
        const guides = await pub.publish({ pages: [guidesHelpId], requestedBy: 'test' });
        assert.equal(guides.state, 'committed', JSON.stringify(guides));
        const after = await live(store);
        for (const p of ['/', '/help', '/questions']) assert.deepEqual(after.cr.entries[p], before.cr.entries[p], `${p} unchanged`);
        assert.equal(after.cr.entries['/guides/help'].page_id, guidesHelpId);
        assert.notDeepEqual(after.cr.entries['/guides/help'].media, before.cr.entries['/'].media, 'distinct media keys for equal image names');
        assert.ok(writes(store, mark).every(([, key]) => !key.includes('content/') && !key.includes('guides/')), 'no source paths in keys');
      } finally {
        pub.close();
      }
    } finally {
      await combined.dispose();
    }
    assert.equal(existsSync(combined.root), false, 'the private combined directory is removed');
  });

  test('identity never depends on the list order; without the store a persisting pin is refused, a read-only one is provisional', async () => {
    const dir = await tempDir('content-root-order');
    try {
      await makeFolder(path.join(dir, 'content'), [{ file: 'help.md', id: 'help', pagePath: '/help', title: 'Help' }]);
      await makeFolder(path.join(dir, 'about'), [{ file: 'help.md', id: 'help', pagePath: '/about/help', title: 'About help' }]);
      await makeFolder(path.join(dir, 'zeta'), [{ file: 'help.md', id: 'help', pagePath: '/zeta/help', title: 'Zeta help' }]);
      const sources = [
        { id: 'zeta', plugin: 'local-markdown', owns: ['/zeta'], settings: { root: './zeta' } },
        { id: 'about', plugin: 'local-markdown', owns: ['/about'], settings: { root: './about' } },
        { id: 'content', plugin: 'local-markdown', owns: ['=/', '/help'], settings: { root: './content' } },
      ];
      const site = makeSite({ dir, sources, registry });
      await assert.rejects(resolveContentRoot(site, { registry, persistIdentity: true }), (e) => e.code === 'SOURCE_IDENTITY_UNVERIFIED');
      const provisional = await resolveContentRoot(site, { registry, persistIdentity: false });
      assert.equal(provisional.provisional, true);
      await provisional.dispose();
      const ids = async (list) => {
        const root = await resolveContentRoot(makeSite({ dir, sources: list, registry }), { registry, persistIdentity: false, publishedPages: NO_PAGES });
        try {
          const out = {};
          for (const id of root.sourceRoots) out[id] = (await readFile(path.join(root.root, id, 'help.md'), 'utf8')).split('\n')[1];
          return out;
        } finally {
          await root.dispose();
        }
      };
      const expected = await ids(sources);
      assert.equal(expected.content, 'id: help');
      assert.match(expected.about, /^id: help-[0-9a-f]{12}$/);
      assert.match(expected.zeta, /^id: help-[0-9a-f]{12}$/);
      assert.notEqual(expected.about, expected.zeta);
      assert.deepEqual(await ids([...sources].reverse()), expected);
    } finally {
      await removeDir(dir);
    }
  });

  test('ownership and isolation failures stop before anything is prepared; read-only use writes no identity', async () => {
    const dir = await tempDir('content-root');
    try {
      await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'Home' }, { file: 'x.md', id: 'x', pagePath: '/guides/x', title: 'X' }]);
      await makeFolder(path.join(dir, 'guides'), [{ file: 'a.md', id: 'a', pagePath: '/guides/a', title: 'A' }]);
      const site = makeSite({ dir, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } }, { id: 'guides', plugin: 'local-markdown', owns: ['/guides'], settings: { root: './guides' } }], registry });
      await assert.rejects(resolveContentRoot(site, { registry, persistIdentity: false, publishedPages: NO_PAGES }), (e) => e.code === 'SOURCE_PATH_NOT_OWNED' && /x\.md: path \/guides\/x is not owned by source "content"/.test(e.message));
      await writeFile(path.join(dir, 'content', 'x.md'), '---\nid: x\npath: /x\ntitle: X\n---\n\n# X\n\n![Other](../guides/images/road.jpg)\n');
      const wide = makeSite({ dir, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['=/', '/x'], settings: { root: './content' } }, { id: 'guides', plugin: 'local-markdown', owns: ['/guides'], settings: { root: './guides' } }], registry });
      await assert.rejects(resolveContentRoot(wide, { registry, persistIdentity: false, publishedPages: NO_PAGES }), (e) => e.code === 'SOURCE_PATH_NOT_OWNED' && /image guides\/images\/road\.jpg lies outside source "content"/.test(e.message));
      assert.equal(existsSync(site.dbPath), false, 'read-only commands write no identity');
      // A single folder owning `/` writes nothing either.
      const whole = makeSite({ dir, id: 'whole', sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }], registry });
      const wholeState = { ...whole, stateDir: path.join(dir, 'whole-state'), dbPath: path.join(dir, 'whole-state', 'p.sqlite') };
      const root = await resolveContentRoot(wholeState, { registry, persistIdentity: true });
      assert.equal(root.layout, 'folder');
      assert.equal(existsSync(wholeState.dbPath), false);
      // A single folder owning less is still its own root, with ownership checked.
      const single = makeSite({ dir, sources: [{ id: 'guides', plugin: 'local-markdown', owns: ['/elsewhere'], settings: { root: './guides' } }], registry });
      await assert.rejects(resolveContentRoot(single, { registry, persistIdentity: false, publishedPages: NO_PAGES }), (e) => e.code === 'SOURCE_PATH_NOT_OWNED');
    } finally {
      await removeDir(dir);
    }
  });

  test('a remote source needs a selected snapshot (SOURCE_NOT_SYNCED); then its snapshot, never upstream, is read', async () => {
    const dir = await tempDir('content-root-remote');
    try {
      await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'Home' }]);
      await writeFixturePages(path.join(dir, 'up'), { revision: 'r1', token: 't0ken-value', items: [{ nativeId: 'doc:a', path: '/docs/a', title: 'A', body: 'Synced.' }] });
      const sources = [
        { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } },
        { id: 'docs', plugin: 'fixture-pages', owns: ['/docs'], settings: { file: './up/pages.json' }, credentials: { token: 'DOCS_TOKEN' } },
      ];
      const site = makeSite({ dir, sources, registry });
      await assert.rejects(resolveContentRoot(site, { registry, persistIdentity: false, publishedPages: NO_PAGES }), (e) => e.code === 'SOURCE_NOT_SYNCED' && /foliwake source sync --source docs/.test(e.message));
      // Disabled and never synced: left out instead.
      const disabled = makeSite({ dir, sources: [sources[0], { ...sources[1], enabled: false }], registry });
      const without = await resolveContentRoot(disabled, { registry, persistIdentity: false, publishedPages: NO_PAGES });
      assert.deepEqual(without.sourceRoots, ['content']);
      await without.dispose();
      const synced = await syncSource(site, 'docs', { registry, env: { DOCS_TOKEN: 't0ken-value' }, publishedPages: NO_PAGES });
      assert.equal(synced.status, 'selected', JSON.stringify(synced));
      await writeFixturePages(path.join(dir, 'up'), { revision: 'r2', token: 't0ken-value', items: [{ nativeId: 'doc:a', path: '/docs/a', title: 'A', body: 'Unsynced upstream edit.' }] });
      const root = await resolveContentRoot(site, { registry, persistIdentity: false, publishedPages: NO_PAGES });
      try {
        const page = await readFile(path.join(root.root, 'docs', 'doc-a.md'), 'utf8');
        assert.match(page, /Synced\./);
        assert.match(page, /^---\nid: doc-a-[0-9a-f]{12}\n/);
      } finally {
        await root.dispose();
      }
    } finally {
      await removeDir(dir);
    }
  });
});
