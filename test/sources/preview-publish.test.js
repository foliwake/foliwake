// Multiple sources with preview and publish on the real local store
// (SeaweedFS), through the CLI command layer in-process:
// - sync never changes refs/live.json or refs/preview.json;
// - a remote source needs a selected snapshot; preview/publish read it, never upstream;
// - previewing/publishing one source's page leaves the other sources' live entries unchanged;
// - a one-folder site narrowed to two sources keeps byte-identical entries
//   (publish → noop).
// A site with a snapshot source publishes only a reviewed preview (the
// CLI requires --expect there): `reviewed()` previews the same pages, then
// publishes with `expect` set to that preview release. Refusals that happen
// before the expect check pass the current preview release.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { runCommand } from '../../dist/cli/commands.js';
import { loadProjectConfig } from '../../dist/sites/config.js';
import { summarizeSources } from '../../dist/sources/snapshots.js';
import { createS3Store } from '../../dist/store/index.js';
import { makeProject } from '../publish/sites-helpers.js';
import { deleteTestBucket } from '../store/helpers.js';
import { installPlugins, makeFolder, writeFixturePages } from './helpers.js';
import { adoptPagesThroughCore, codePrepareThroughCore, syncThroughCore } from '../helpers/core-sync.js';

const reachable = await fetch('http://127.0.0.1:8333', { signal: AbortSignal.timeout(1500) }).then(() => true, () => false);
const skip = process.env.FOLIWAKE_SKIP_STORE === '1' || !reachable ? 'local SeaweedFS not reachable or FOLIWAKE_SKIP_STORE=1' : false;
const SECRET = 'publish-test-token';

describe('content sources with preview and publish on SeaweedFS', { skip }, () => {
  let project;
  let config;

  async function writeConfig(transform) {
    config = transform(config);
    await writeFile(project.file, JSON.stringify(config, null, 2));
  }
  async function run(name, args, site, extra = {}) {
    if (name === 'sync') return syncThroughCore({ configFile: project.file, site, source: extra.source });
    const lines = [];
    const log = console.log;
    console.log = (...values) => lines.push(values.join(' '));
    try {
      const code = await runCommand({ name, args, options: { config: project.file, site, json: true, ...extra } });
      return { code, json: lines.length ? JSON.parse(lines.join('\n')) : null };
    } finally {
      console.log = log;
    }
  }
  const storeOf = (id) => createS3Store(project.site(id).store);
  // The current preview release of a site (what `--expect` names after a review).
  const currentPreview = async (id) => JSON.parse(await getBytes(id, 'refs/preview.json')).site_release;
  // Preview `pages`, then publish exactly that reviewed preview (`--expect`).
  async function reviewed(pages, site, extra = {}) {
    const preview = await run('preview', pages, site, extra);
    assert.equal(preview.code, 0, JSON.stringify(preview.json));
    return run('publish', pages, site, { ...extra, expect: await currentPreview(site) });
  }
  async function getBytes(id, key) {
    const result = await storeOf(id).get(key);
    return result.status === 'ok' ? result.body : null;
  }
  async function entries(id, channel) {
    const prefix = channel === 'preview' ? 'preview/' : '';
    const ref = JSON.parse(await getBytes(id, `refs/${channel}.json`));
    const sr = JSON.parse(await getBytes(id, `${prefix}site-releases/${ref.site_release}.json`));
    return JSON.parse(await getBytes(id, `${prefix}content-releases/${sr.content_release}.json`)).entries;
  }
  const refs = async (id) => [await getBytes(id, 'refs/live.json'), await getBytes(id, 'refs/preview.json')];
  const edit = async (file, from, to) => writeFile(file, (await readFile(file, 'utf8')).replace(from, to));

  before(async () => {
    project = await makeProject({ ids: ['a', 'b', 'c'] });
    process.env.FOLIWAKE_PLUGINS = await installPlugins(project.root);
    process.env.DOCS_TOKEN = SECRET;
    config = JSON.parse(await readFile(project.file, 'utf8'));
    for (const id of ['a', 'b']) assert.ok(project.site(id).store.bucket.startsWith('foliwake-test-'));
    await makeFolder(path.join(project.root, 'a-guides'), [{ file: 'help.md', id: 'help', pagePath: '/guides/help', title: 'Guide help', body: 'Guide v1.', image: './images/road.jpg' }]);
    await writeFixturePages(path.join(project.root, 'a-docs'), { revision: 'r1', token: SECRET, items: [{ nativeId: 'doc:a', path: '/docs/a', title: 'Doc A', body: 'Docs v1.' }] });
    await writeConfig((c) => ({
      ...c,
      sites: c.sites.map((site) => (site.id === 'a'
        ? {
            ...site,
            sources: [
              { id: 'content', plugin: 'local-markdown', owns: ['=/', '/help', '/questions'], settings: { root: site.sources[0].settings.root } },
              { id: 'guides', plugin: 'local-markdown', owns: ['/guides'], settings: { root: './a-guides' } },
              { id: 'docs', plugin: 'fixture-pages', owns: ['/docs'], settings: { file: './a-docs/pages.json' }, credentials: { token: 'DOCS_TOKEN' } },
            ],
          }
        : site)),
    }));
  });

  after(async () => {
    delete process.env.FOLIWAKE_PLUGINS;
    delete process.env.DOCS_TOKEN;
    if (!project) return;
    for (const id of ['a', 'b', 'c']) await deleteTestBucket(project.site(id).store);
    await project.cleanup();
  });

  test('three sources: sync leaves refs alone; publishing one source page keeps every other live entry', async () => {
    assert.equal((await codePrepareThroughCore({ configFile: project.file, site: 'a' })).code, 0);
    await assert.rejects(run('preview', [], 'a'), (e) => e.code === 'SOURCE_NOT_SYNCED');
    assert.equal(await getBytes('a', 'refs/preview.json'), null, 'nothing was previewed');

    const beforeSync = await refs('a');
    const synced = await run('sync', [], 'a');
    assert.equal(synced.code, 0, JSON.stringify(synced.json));
    assert.deepEqual(synced.json.results.map((r) => r.status), ['selected', 'selected', 'selected']);
    assert.deepEqual(await refs('a'), beforeSync, 'sync never changes refs/live.json or refs/preview.json');
    assert.ok(!JSON.stringify(synced.json).includes(SECRET));

    const docsId = synced.json.results.find((r) => r.source === 'docs').items[0].page_id;
    assert.match(docsId, /^doc-a-[0-9a-f]{12}$/);
    const guidesId = synced.json.results.find((r) => r.source === 'guides').items[0].page_id;
    assert.match(guidesId, /^help-[0-9a-f]{12}$/, 'the primary content keeps help; guides gets a namespaced id');
    const all = ['home', 'help', 'questions', guidesId, docsId];
    const first = await reviewed(all, 'a');
    assert.equal(first.json.state, 'done', JSON.stringify(first.json));
    const live1 = await entries('a', 'live');
    assert.deepEqual(Object.keys(live1).sort(), ['/', '/docs/a', '/guides/help', '/help', '/questions']);
    assert.equal(live1['/guides/help'].page_id, guidesId);
    assert.equal(live1['/docs/a'].page_id, docsId);

    // Edit all three sources; only the docs sync is explicit, upstream docs move on afterwards.
    await edit(path.join(project.root, 'a-content', 'help.md'), 'Help for site A.', 'Help edited, not published.');
    await edit(path.join(project.root, 'a-guides', 'help.md'), 'Guide v1.', 'Guide v2.');
    await writeFixturePages(path.join(project.root, 'a-docs'), { revision: 'r2', token: SECRET, items: [{ nativeId: 'doc:a', path: '/docs/a', title: 'Doc A', body: 'Docs v2.' }] });
    const beforeResync = await refs('a');
    assert.equal((await run('sync', [], 'a')).code, 0);
    assert.deepEqual(await refs('a'), beforeResync);
    await writeFixturePages(path.join(project.root, 'a-docs'), { revision: 'r3', token: SECRET, items: [{ nativeId: 'doc:a', path: '/docs/a', title: 'Doc A', body: 'Docs v3, never synced.' }] });

    // Preview one guides page: refs/preview.json changes (by contract), refs/live.json never does.
    const previewBefore = await entries('a', 'live');
    const preview = await run('preview', [guidesId], 'a');
    assert.equal(preview.code, 0, JSON.stringify(preview.json));
    assert.deepEqual(await entries('a', 'live'), previewBefore);
    // Publish only the guides page: /help (edited in another source) and /docs/a keep their entries.
    const one = await run('publish', [guidesId], 'a', { expect: await currentPreview('a') });
    assert.equal(one.json.state, 'done', JSON.stringify(one.json));
    const live2 = await entries('a', 'live');
    for (const p of ['/', '/help', '/questions', '/docs/a']) assert.deepEqual(live2[p], live1[p], `${p} unchanged`);
    assert.notDeepEqual(live2['/guides/help'], live1['/guides/help']);
    // The docs page publishes from the synced snapshot (v2), never the newer upstream (v3).
    const docs = await reviewed([docsId], 'a');
    assert.equal(docs.json.state, 'done');
    const body = (await getBytes('a', `blobs/sha256/${(await entries('a', 'live'))['/docs/a'].body.replace('sha256:', '')}`)).toString('utf8');
    assert.match(body, /Docs v2\./);
    assert.doesNotMatch(body, /Docs v3/);
    assert.deepEqual((await entries('a', 'live'))['/help'], live1['/help']);

    // A rejected sync: the docs page is not silently published from the older snapshot.
    await writeFixturePages(path.join(project.root, 'a-docs'), { revision: 'r4', token: SECRET, items: [{ nativeId: 'doc:a', path: '/docs/a', title: 'Doc A', body: 'Docs v4.', fail: true }] });
    const rejected = await run('sync', [], 'a');
    assert.equal(rejected.code, 1);
    assert.equal(rejected.json.results.find((r) => r.source === 'docs').status, 'rejected');
    const liveBefore = await getBytes('a', 'refs/live.json');
    await assert.rejects(run('publish', [docsId], 'a', { expect: await currentPreview('a') }), (e) => e.code === 'SOURCE_SYNC_REJECTED' && /--use-selected docs/.test(e.message));
    await assert.rejects(run('preview', [], 'a'), (e) => e.code === 'SOURCE_SYNC_REJECTED');
    assert.deepEqual(await getBytes('a', 'refs/live.json'), liveBefore, 'nothing was published');
    // Pages of other sources still publish; --use-selected publishes the accepted version explicitly.
    // Explicitly named pages of healthy sources are not blocked (preview and publish).
    const previewBefore2 = await getBytes('a', 'refs/preview.json');
    const healthy = await run('preview', [guidesId, 'home'], 'a');
    assert.equal(healthy.code, 0, JSON.stringify(healthy.json));
    assert.notDeepEqual(await getBytes('a', 'refs/preview.json'), previewBefore2, 'a successful preview changes refs/preview.json');
    assert.deepEqual(await getBytes('a', 'refs/live.json'), liveBefore, '… never refs/live.json');
    await assert.rejects(run('preview', [docsId], 'a'), (e) => e.code === 'SOURCE_SYNC_REJECTED' && /\(2\) name only pages of healthy sources explicitly/.test(e.message));
    assert.equal((await reviewed([guidesId], 'a')).code, 0);
    const explicit = await reviewed([docsId], 'a', { 'use-selected': 'docs' });
    assert.equal(explicit.code, 0, JSON.stringify(explicit.json));
    assert.ok(['noop', 'done'].includes(explicit.json.state));
    const sources = await summarizeSources((await loadProjectConfig({ file: project.file })).sites.get('a'), null);
    assert.equal(sources.sources.find((s) => s.id === 'docs').stale, true);
  });

  test('one folder → the same folder again → narrowed to two sources: identical entries, publish is a noop', async () => {
    // Site a (same source ids, paths and native ids) is isolated from everything below.
    const siteALive = await getBytes('a', 'refs/live.json');
    assert.equal((await codePrepareThroughCore({ configFile: project.file, site: 'b' })).code, 0);
    const first = await run('publish', ['help', 'home', 'questions'], 'b');
    assert.equal(first.json.state, 'done', JSON.stringify(first.json));
    const folderRoot = project.site('b').contentRoot;
    const liveBefore = await getBytes('b', 'refs/live.json');
    const entriesBefore = await entries('b', 'live');

    const setB = (sources) => writeConfig((c) => ({ ...c, sites: c.sites.map((site) => (site.id === 'b' ? { ...site, sources } : site)) }));
    await setB([{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: folderRoot } }]);
    const again = await run('publish', ['help', 'home', 'questions'], 'b');
    assert.equal(again.json.state, 'noop', JSON.stringify(again.json));
    assert.deepEqual(await getBytes('b', 'refs/live.json'), liveBefore);

    await makeFolder(path.join(project.root, 'b-guides'), [{ file: 'g.md', id: 'help', pagePath: '/guides/help', title: 'Guide', image: './images/road.jpg' }]);
    await setB([
      { id: 'content', plugin: 'local-markdown', owns: ['=/', '/help', '/questions'], settings: { root: folderRoot } },
      { id: 'guides', plugin: 'local-markdown', owns: ['/guides'], settings: { root: './b-guides' } },
    ]);
    const narrowed = await run('publish', ['help', 'home', 'questions'], 'b');
    assert.equal(narrowed.json.state, 'noop', JSON.stringify(narrowed.json));
    assert.deepEqual(await getBytes('b', 'refs/live.json'), liveBefore);
    assert.deepEqual(await entries('b', 'live'), entriesBefore);
    const { readIdentityFile } = await import('../../dist/sources/identity.js');
    const bGuides = (await readIdentityFile(project.site('b').dbPath, 'b')).bindings.find((r) => r.source === 'guides').page_id;
    assert.match(bGuides, /^help-[0-9a-f]{12}$/);
    const guides = await run('publish', [bGuides], 'b');
    assert.equal(guides.json.state, 'done');
    const after = await entries('b', 'live');
    for (const p of ['/', '/help', '/questions']) assert.deepEqual(after[p], entriesBefore[p]);
    assert.equal(after['/guides/help'].page_id, bGuides);
    assert.deepEqual(await getBytes('a', 'refs/live.json'), siteALive, 'two sites with equal source ids and native ids stay isolated');
  });

  test('one folder → a single remote source owning /: blocked until the operator accepts ownership, then the published ids are kept', async () => {
    assert.equal((await codePrepareThroughCore({ configFile: project.file, site: 'c' })).code, 0);
    assert.equal((await run('publish', ['help', 'home', 'questions'], 'c')).json.state, 'done');
    const liveBefore = await entries('c', 'live');
    await writeFixturePages(path.join(project.root, 'c-git'), { revision: 'r1', token: SECRET, items: [
      { nativeId: 'help', path: '/help', title: 'Help', body: 'From git.' },
      { nativeId: 'home', path: '/', title: 'Home', body: 'From git.' },
      { nativeId: 'questions', path: '/questions', title: 'Questions', body: 'From git.' },
    ] });
    await writeConfig((c) => ({ ...c, sites: c.sites.map((site) => (site.id === 'c' ? { ...site, sources: [{ id: 'git', plugin: 'fixture-pages', owns: ['/'], settings: { file: './c-git/pages.json' }, credentials: { token: 'DOCS_TOKEN' } }] } : site)) }));
    const blocked = await run('sync', [], 'c');
    assert.equal(blocked.code, 1);
    assert.equal(blocked.json.results[0].code, 'SOURCE_OWNERSHIP_UNACCEPTED');
    assert.deepEqual(await entries('c', 'live'), liveBefore, 'nothing renamed or published');
    const accepted = await adoptPagesThroughCore({ configFile: project.file, site: 'c', source: 'git' });
    assert.equal(accepted.code, 0);
    assert.deepEqual(accepted.json.accepted.sort(), ['help', 'home', 'questions']);
    const synced = await run('sync', [], 'c');
    assert.equal(synced.code, 0, JSON.stringify(synced.json));
    assert.deepEqual(synced.json.results[0].items.map((i) => i.page_id).sort(), ['help', 'home', 'questions']);
    const published = await reviewed(['help', 'home', 'questions'], 'c');
    assert.equal(published.json.state, 'done');
    const after = await entries('c', 'live');
    for (const p of ['/', '/help', '/questions']) assert.equal(after[p].page_id, liveBefore[p].page_id, `${p} keeps its page id`);
  });
});
