// Page identity without a front-matter `id` (content-source-plugins.md §5.2, M2): a plugin reports the
// document path at discovery (ItemDescriptor.path); the engine applies `ignore` rules before reading,
// names new namespaced IDs after the (mapped) path, and gives a document without `id` its bound page ID
// in the sync and whenever the snapshot is compiled. Pages that write `id` behave as before.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { buildSite } from '../../dist/content/index.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { bindPageIds, namespacedPageId, readIdentityFile } from '../../dist/sources/identity.js';
import { screenListed } from '../../dist/sources/listed-paths.js';
import { readReasons } from '../../dist/sources/scope-plan.js';
import { resolveContentRoot } from '../../dist/sources/snapshots.js';
import { NO_PUBLISHED, installPlugins, makeSite, registryOf, removeDir, tempDir, writeFixturePages } from './helpers.js';

const TOKEN = 'optional-id-token';
const env = { DOCS_TOKEN: TOKEN };
const HASH = /-[0-9a-f]{12}$/;
let deployment;
let registry;
const dirs = [];
before(async () => {
  deployment = await tempDir('optional-id-plugins');
  registry = await registryOf(await installPlugins(deployment));
});
after(() => Promise.all([deployment, ...dirs].map(removeDir)));

const docsSource = (extra = {}) => ({
  id: 'docs',
  plugin: 'fixture-pages',
  owns: ['/docs'],
  settings: { file: './up/pages.json' },
  credentials: { token: 'DOCS_TOKEN' },
  ...extra,
});
const RULES = [
  { match: 'drafts/{*}.md', ignore: true },
  { match: 'guides/{name}.md', path: '/docs/guides/{name}' },
];

async function siteWith(items, extra = {}) {
  const dir = await tempDir('optional-id');
  dirs.push(dir);
  const write = (list) => writeFixturePages(path.join(dir, 'up'), { revision: `r${Date.now()}`, token: TOKEN, items: list });
  await write(items);
  return { dir, write, site: makeSite({ dir, registry, sources: [docsSource(extra)] }) };
}
const sync = (site) => syncSource(site, 'docs', { registry, env, publishedPages: NO_PUBLISHED });
const bound = async (site) => Object.fromEntries((await readIdentityFile(site.dbPath, site.id)).bindings.map((b) => [b.native_id, b.page_id]));
// A page that writes no id, listed with its document path.
const guide = (name, extra = {}) => {
  const document = `guides/${name}.md`;
  return { nativeId: `doc:${name}`, title: name, body: 'x', noId: true, document, listPath: document, ...extra };
};

describe('namespaced page ids named after a path', () => {
  test('the head is only the readable part: the hash stays over [source, native id]', () => {
    const plain = namespacedPageId('docs', 'doc:a');
    const named = namespacedPageId('docs', 'doc:a', '/docs/guides/a');
    assert.equal(named, `docs-guides-a${plain.slice(plain.lastIndexOf('-'))}`);
    assert.equal(namespacedPageId('docs', 'doc:a', '***'), `page${plain.slice(plain.lastIndexOf('-'))}`);
  });

  test('an existing binding wins over any head; two items with one head still get two ids', () => {
    const state = { bindings: [{ source: 'docs', native_id: 'doc:a', page_id: 'old-id', basis: 'qualified' }], ledger: [], acceptances: [] };
    const sources = [{ id: 'docs', primary: false, ownership: [] }];
    const requests = [
      { source: 'docs', nativeId: 'doc:a', head: '/docs/new' },
      { source: 'docs', nativeId: 'doc:b', head: '/docs/same' },
      { source: 'docs', nativeId: 'doc:c', head: '/docs/same' },
    ];
    const out = bindPageIds({ sources, requests, state });
    assert.deepEqual(out.conflicts, []);
    assert.equal(out.assigned.get(JSON.stringify(['docs', 'doc:a'])).pageId, 'old-id');
    const b = out.assigned.get(JSON.stringify(['docs', 'doc:b'])).pageId;
    const c = out.assigned.get(JSON.stringify(['docs', 'doc:c'])).pageId;
    assert.match(b, /^docs-same-[0-9a-f]{12}$/);
    assert.match(c, /^docs-same-[0-9a-f]{12}$/);
    assert.notEqual(b, c);
  });
});

describe('discovery paths before the read', () => {
  test('a path that cannot be a document is dropped from the item (read as without one); a secret in it fails', () => {
    const listed = [{ nativeId: 'a', revision: null, path: '../a.md' }, { nativeId: 'b', revision: null, path: 'b.md' }];
    const out = screenListed(listed, 'docs', [], () => false);
    assert.deepEqual(out.items, [{ nativeId: 'a', revision: null }, listed[1]]);
    assert.deepEqual(out.requests, [{ source: 'docs', nativeId: 'a' }, { source: 'docs', nativeId: 'b', head: 'b' }]);
    assert.throws(() => screenListed(listed, 'docs', [], (text) => text === 'b.md'), { code: 'SOURCE_INVALID_OUTPUT' });
  });

  test('an incremental or scoped base never keeps an item listed under another document path', () => {
    const plan = { incremental: false, record: { fingerprints: null } };
    const before = { native_id: 'a', page_id: 'p', document: 'old.md', revision: 'r1' };
    const same = readReasons(plan, { nativeId: 'a', revision: 'r1', path: 'old.md' }, before, 'p', new Set());
    assert.deepEqual(same.why, []);
    const moved = readReasons(plan, { nativeId: 'a', revision: 'r1', path: 'new.md' }, before, 'p', new Set());
    assert.deepEqual(moved.why, ['document-moved']);
  });
});

describe('a synced source whose documents write no id', () => {
  test('bound at the first sync (head from the mapped path); the snapshot compiles with the bound ids', async () => {
    const { site } = await siteWith([guide('intro'), guide('setup', { path: '/docs/setup-page' })], { mappings: RULES });
    const result = await sync(site);
    assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
    const ids = await bound(site);
    assert.match(ids['doc:intro'], /^docs-guides-intro-[0-9a-f]{12}$/);
    // The head comes from the rule's path, never from the file's own `path:` (unknown before the read).
    assert.match(ids['doc:setup'], /^docs-guides-setup-[0-9a-f]{12}$/);
    assert.deepEqual(result.items.map((i) => [i.native_id, i.page_id, i.path]).sort(), [
      ['doc:intro', ids['doc:intro'], '/docs/guides/intro'],
      ['doc:setup', ids['doc:setup'], '/docs/setup-page'],
    ]);
    const content = await resolveContentRoot(site, { registry, persistIdentity: false });
    const built = await buildSite({ cwd: content.root, contentRoot: content.root, renderPages: () => false, mapper: content.mapper });
    assert.deepEqual(built.diagnostics.filter((d) => d.severity === 'error'), []);
    assert.deepEqual(built.pages.map((p) => [p.source, p.id]).sort(), [
      ['docs/guides/intro.md', ids['doc:intro']],
      ['docs/guides/setup.md', ids['doc:setup']],
    ]);
    await content.dispose();
  });

  test('without rules the head is the document path; a move keeps the page id and changes only the path', async () => {
    const { site, write } = await siteWith([guide('intro', { path: '/docs/intro' })]);
    const first = await sync(site);
    assert.equal(first.status, 'selected', JSON.stringify(first.diagnostics));
    const id = (await bound(site))['doc:intro'];
    assert.match(id, /^guides-intro-[0-9a-f]{12}$/);
    await write([guide('intro', { path: '/docs/moved', document: 'other/renamed.md', listPath: 'other/renamed.md' })]);
    const second = await sync(site);
    assert.equal(second.status, 'selected', JSON.stringify(second.diagnostics));
    assert.equal((await bound(site))['doc:intro'], id);
    assert.deepEqual(second.items.map((i) => [i.page_id, i.path, i.document]), [[id, '/docs/moved', 'other/renamed.md']]);
  });

  test('an ignored document is never read and never bound', async () => {
    const draft = { nativeId: 'doc:draft', title: 'Draft', body: 'x', fail: true, noId: true, document: 'drafts/wip.md', listPath: 'drafts/wip.md' };
    const { site } = await siteWith([guide('intro'), draft], { mappings: RULES });
    const result = await sync(site);
    assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
    assert.deepEqual(result.items.map((i) => i.native_id), ['doc:intro']);
    assert.equal((await bound(site))['doc:draft'], undefined);
    // Without the reported path the same item is read (and its upstream error rejects the sync).
    const { site: unlisted } = await siteWith([guide('intro'), { ...draft, listPath: undefined }], { mappings: RULES });
    assert.equal((await sync(unlisted)).status, 'rejected');
  });

  test('a page read under another document than it was listed with is refused', async () => {
    const { site } = await siteWith([guide('intro', { path: '/docs/intro', listPath: 'guides/other.md' })]);
    const result = await sync(site);
    assert.equal(result.status, 'rejected');
    const refused = result.diagnostics.find((d) => d.code === 'SOURCE_INVALID_OUTPUT');
    assert.match(refused.message, /listed with the document path "guides\/other\.md" but read as "guides\/intro\.md"/);
  });

  test('a written id must still be the page id; an invalid written id is an error, never replaced', async () => {
    const { site } = await siteWith([guide('intro', { path: '/docs/intro', noId: false, writtenId: 'someone-else' })]);
    const result = await sync(site);
    assert.equal(result.status, 'rejected');
    const mismatch = /front-matter id "someone-else" is not the engine-assigned page id/;
    assert.ok(result.diagnostics.some((d) => d.code === 'SOURCE_INVALID_OUTPUT' && mismatch.test(d.message)));
    const { site: invalid } = await siteWith([guide('intro', { path: '/docs/intro', noId: false, writtenId: 'Not_An_Id' })]);
    const rejected = await sync(invalid);
    assert.equal(rejected.status, 'rejected');
    assert.ok(rejected.diagnostics.some((d) => d.code === 'CONTENT_ID_INVALID'), JSON.stringify(rejected.diagnostics.map((d) => d.code)));
  });

  test('pages that write their id and report no path: ids, items and digests as before', async () => {
    const items = [{ nativeId: 'doc:a', path: '/docs/a', title: 'A', body: 'x' }];
    const { site } = await siteWith(items);
    const result = await sync(site);
    assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
    assert.equal((await bound(site))['doc:a'], namespacedPageId('docs', 'doc:a'));
    const { site: listed } = await siteWith([{ ...items[0], listPath: 'doc-a.md' }]);
    const again = await sync(listed);
    assert.equal(again.status, 'selected', JSON.stringify(again.diagnostics));
    // Reporting the path changes only the readable head of a new id.
    assert.match((await bound(listed))['doc:a'], HASH);
    assert.equal((await bound(listed))['doc:a'], namespacedPageId('docs', 'doc:a', 'doc-a'));
  });
});

describe('the front matter of a compiled page with an assigned id', () => {
  test('a file without id needs one unless the engine assigned it', async () => {
    const dir = await tempDir('optional-id-build');
    dirs.push(dir);
    const { writeFile } = await import('node:fs/promises');
    await writeFile(path.join(dir, 'a.md'), ['---', 'path: /a', 'title: A', '---', '', '# A', ''].join('\n'));
    const plain = await buildSite({ cwd: dir, contentRoot: dir, renderPages: () => false });
    assert.ok(plain.diagnostics.some((d) => d.code === 'CONTENT_FRONT_MATTER_FIELD_MISSING' && d.field === 'id'));
    const assigned = await buildSite({ cwd: dir, contentRoot: dir, renderPages: () => false, mapper: () => ({ kind: 'assigned', pageId: 'bound-a' }) });
    assert.deepEqual(assigned.diagnostics.filter((d) => d.severity === 'error'), []);
    assert.equal(assigned.pages[0].id, 'bound-a');
  });
});
