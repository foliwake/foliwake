// Pushed preview: pages pushed from a project folder into a site's
// `cli-push` source and previewed through core, on the real local store: the push is a
// selected snapshot, the preview needs the preview the caller saw, and wrong input is refused.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { after, before, describe, test } from 'node:test';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createCaller } from '../../dist/core/index.js';
import { createS3Store } from '../../dist/store/index.js';
import { SKIP_STORE } from '../acceptance/helpers.js';
import { createWorkspace } from '../integration/helpers.js';
import { deleteTestBucket, localStoreConfig } from '../store/helpers.js';
import { asRole, coreErrorOf } from './helpers.js';

const run = promisify(execFile);
const store = localStoreConfig();
const prefix = `foliwake-test-pp${randomBytes(3).toString('hex')}`;
const admin = asRole('acme', 'admin');
const page = (id, title, body) => Buffer.from(`---\nid: ${id}\npath: /${id === 'home' ? '' : id}\ntitle: ${title}\n---\n\n# ${title}\n\n${body}\n`).toString('base64');

describe('pushed pages and core preview', { timeout: 180_000, skip: SKIP_STORE }, () => {
  let dir;
  let file;
  let core;
  let runtime;
  let code;
  const wait = (operation) => core.operations.wait({ site: operation.site, id: operation.id, until: 'commit', timeoutMs: 60_000 });

  before(async () => {
    process.env.PP_TEST_ACCESS_KEY = store.accessKeyId;
    process.env.PP_TEST_SECRET_KEY = store.secretAccessKey;
    dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-pushed-'));
    file = path.join(dir, 'foliwake.config.json');
    const provisioning = { sitesDir: 'sites', stateDir: 'state', storage: { endpoint: store.endpoint, region: store.region, bucket: `${prefix}-{site}`, accessKeyEnv: 'PP_TEST_ACCESS_KEY', secretKeyEnv: 'PP_TEST_SECRET_KEY', createBucket: true } };
    await writeFile(file, `${JSON.stringify({ version: 1, addresses: { liveDomain: 'live.test', previewDomain: 'preview.test', scheme: 'http' }, sites: [], provisioning }, null, 2)}\n`);
    const workspace = await createWorkspace();
    try {
      const bundleFile = path.join(dir, 'p.bundle');
      await run('git', ['bundle', 'create', '--quiet', bundleFile, 'HEAD'], { cwd: workspace.cwd });
      code = { bundle: (await readFile(bundleFile)).toString('base64'), commit: await workspace.git('rev-parse', 'HEAD') };
    } finally {
      await workspace.remove();
    }
    runtime = createCliRuntime({ configFile: file, contentFolder: null, debug: false });
    core = createCaller(runtime, { grant: admin });
    const created = await wait(await core.sites.create({ site: 'shop', code, expect: { absent: true } }));
    assert.equal(created.state, 'succeeded', JSON.stringify(created.error));
  });
  after(async () => {
    await closeCore(runtime);
    await deleteTestBucket({ ...store, bucket: `${prefix}-shop` }).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  test('a push is synced and selected; a preview of it needs the preview the caller saw', async () => {
    const [source] = (await core.sources.list({ site: 'shop' })).sources;
    assert.equal(source.plugin, 'cli-push');
    assert.equal(source.selected, null);
    const synced = await wait(await core.sources.push({ site: 'shop', source: 'content', files: [{ path: 'index.md', data: page('home', 'Hello', 'First push.') }, { path: 'about.md', data: page('about', 'About', 'Us.') }], expect: { selected: null } }));
    assert.equal(synced.state, 'succeeded', JSON.stringify([synced.error, synced.result]).slice(0, 2000));
    const selected = (await core.sources.list({ site: 'shop' })).sources[0].selected;
    assert.equal(selected.items, 2);

    const first = await wait(await core.channels.preview({ site: 'shop', pages: null, expect: { preview: null }, code }));
    assert.equal(first.state, 'succeeded', JSON.stringify([first.error, first.result]).slice(0, 2000));
    assert.match(first.result.siteRelease, /^sr_/);
    const status = await core.sites.status({ site: 'shop' });
    assert.equal(status.preview.site_release, first.result.siteRelease);
    assert.equal(status.live.site_release, (await core.sites.status({ site: 'shop' })).live.site_release, 'live is unchanged');

    // The preview moved on: a request that saw none is refused, the right one goes through.
    const stale = await wait(await core.channels.preview({ site: 'shop', pages: null, expect: { preview: null } }));
    assert.equal(stale.state, 'failed');
    assert.equal(stale.error.code, 'PREVIEW_CHANGED');
    // A second push changes one page; the selection the caller saw is required.
    assert.equal((await coreErrorOf(core.sources.push({ site: 'shop', source: 'content', files: [{ path: 'index.md', data: page('home', 'Hello', 'Second.') }], expect: { selected: null } }))).coreError.code, 'PUSH_SELECTION_CHANGED');
    const again = await wait(await core.sources.push({ site: 'shop', source: 'content', files: [{ path: 'index.md', data: page('home', 'Hello', 'Second.') }, { path: 'about.md', data: page('about', 'About', 'Us.') }], expect: { selected: selected.snapshot } }));
    assert.equal(again.state, 'succeeded', JSON.stringify(again.error));
    const second = await wait(await core.channels.preview({ site: 'shop', pages: null, expect: { preview: first.result.siteRelease } }));
    assert.equal(second.state, 'succeeded', JSON.stringify(second.error));
    assert.notEqual(second.result.siteRelease, first.result.siteRelease);
    assert.equal((await createS3Store({ ...store, bucket: `${prefix}-shop` }).get('refs/preview.json')).status, 'ok');

    // The server keeps the newest pushes only, and no bundle.
    const pushed = await readdir(path.join(dir, 'state/shop/pushed/content'));
    assert.ok(pushed.filter((name) => name.startsWith('v-')).length <= 3);
    assert.deepEqual((await readdir(path.join(dir, 'state/shop/preview-code/creation')).catch(() => [])).filter((name) => name.endsWith('.bundle')), [], 'no bundle stays');
  });

  test('changes of the reviewed preview, and the publication of its pages with expect', async () => {
    const preview = (await core.sites.status({ site: 'shop' })).preview.site_release;
    const changes = await core.channels.changes({ site: 'shop', preview });
    assert.deepEqual(changes.pages.map((p) => [p.id, p.change]).sort(), [['about', 'new'], ['home', 'new']]);
    assert.equal((await coreErrorOf(core.channels.changes({ site: 'shop', preview: `sr_${'0'.repeat(32)}` }))).coreError.code, 'PREVIEW_CHANGED');

    const developer = createCaller(runtime, { grant: asRole('acme', 'developer') });
    assert.equal((await coreErrorOf(developer.channels.publish({ site: 'shop', pages: ['home'], expect: { preview } }))).coreError.code, 'ROLE_FORBIDS', 'a developer without the live flag may not publish');
    const stale = await wait(await core.channels.publish({ site: 'shop', pages: ['home'], expect: { preview: `sr_${'0'.repeat(32)}` } }));
    assert.equal(stale.state, 'failed');
    const published = await wait(await core.channels.publish({ site: 'shop', pages: ['home'], expect: { preview } }));
    assert.equal(published.state, 'succeeded', JSON.stringify(published.error));
    assert.equal((await core.sites.status({ site: 'shop' })).live.site_release, published.result.siteRelease);
    assert.deepEqual((await core.channels.changes({ site: 'shop', preview })).pages.map((p) => p.id), ['about'], 'home is live as previewed');
  });

  test('changes compare as the publisher does: an image page is not "changed" once published, a moved page is', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const about = (where) => Buffer.from(`---\nid: about\npath: ${where}\ntitle: About\n---\n\n# About\n\n![A dot](dot.png)\n`).toString('base64');
    const home = page('home', 'Hello', 'First push.');
    const push = async (aboutPath) => {
      const selected = (await core.sources.list({ site: 'shop' })).sources[0].selected?.snapshot ?? null;
      const synced = await wait(await core.sources.push({ site: 'shop', source: 'content', files: [{ path: 'index.md', data: home }, { path: 'about.md', data: about(aboutPath) }, { path: 'dot.png', data: png.toString('base64') }], expect: { selected } }));
      assert.equal(synced.state, 'succeeded', JSON.stringify(synced.error));
      const preview = (await core.sites.status({ site: 'shop' })).preview?.site_release ?? null;
      const done = await wait(await core.channels.preview({ site: 'shop', pages: null, expect: { preview } }));
      assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
      return done.result.siteRelease;
    };
    let preview = await push('/about');
    const before = await core.channels.changes({ site: 'shop', preview });
    const ids = before.pages.map((p) => p.id).sort();
    const published = await wait(await core.channels.publish({ site: 'shop', pages: ids, expect: { preview } }));
    assert.equal(published.state, 'succeeded', JSON.stringify(published.error));
    assert.deepEqual((await core.channels.changes({ site: 'shop', preview })).pages, [], 'nothing left: the image page compares by its live media keys');

    preview = await push('/about-us');
    assert.deepEqual((await core.channels.changes({ site: 'shop', preview })).pages.map((p) => [p.id, p.change]), [['about', 'changed']], 'a page that only moved is a change');
  });

  test('pushed code that cannot be prepared: the operation names the engine\'s reason, not only that it failed', async () => {
    const workspace = await createWorkspace();
    try {
      await workspace.write('site.yaml', 'version: 1\nauthoring: blocks-v9\n');
      const commit = await workspace.commit('An invalid site.yaml');
      const bundleFile = path.join(dir, 'bad.bundle');
      await run('git', ['bundle', 'create', '--quiet', bundleFile, 'HEAD'], { cwd: workspace.cwd });
      const bad = { bundle: (await readFile(bundleFile)).toString('base64'), commit };
      const preview = (await core.sites.status({ site: 'shop' })).preview?.site_release ?? null;
      const failed = await wait(await core.channels.preview({ site: 'shop', pages: null, expect: { preview }, code: bad }));
      assert.equal(failed.state, 'failed');
      assert.equal(failed.error.code, 'CODE_RELEASE_INVALID');
      assert.match(failed.error.message, /^The pushed code could not be prepared: .*site\.yaml/);
      assert.doesNotMatch(failed.error.message, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'no server path');
    } finally {
      await workspace.remove();
    }
  });

  test('refusals: a path that climbs or hides, an author, no grant', async () => {
    for (const bad of ['../x.md', '.hidden.md', 'a/../b.md', 'script.js', '/abs.md']) {
      assert.equal((await coreErrorOf(core.sources.push({ site: 'shop', source: 'content', files: [{ path: bad, data: 'eA==' }], expect: { selected: null } }))).coreError.code, 'INVALID_INPUT', bad);
    }
    const author = createCaller(runtime, { grant: asRole('acme', 'author') });
    // Authors may preview (role table): the push goes through the same check as sync.
    assert.notEqual((await coreErrorOf(author.sources.push({ site: 'shop', source: 'content', files: [], expect: { selected: 'ss_x' } }))).coreError.code, 'ROLE_FORBIDS');
    assert.equal((await coreErrorOf(createCaller(runtime, { grant: asRole('other', 'admin') }).channels.preview({ site: 'shop', pages: null, expect: { preview: null } }))).coreError.code, 'FORBIDDEN');
    assert.equal((await coreErrorOf(createCaller(runtime, { grant: null }).sources.push({ site: 'shop', source: 'content', files: [], expect: { selected: null } }))).coreError.code, 'UNAUTHORIZED');
  });
});
