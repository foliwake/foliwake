import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { startOrigin } from '@foliwake/origin/server';
import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';
import { coreRouter } from '../../dist/core/router.js';
import { closeCore } from '../../dist/core/operations/executor-of.js';
import { openSitePublisher } from '../../dist/operations/site-content.js';
import { runContentOperation } from '../../dist/operations/content-operation.js';
import { writeStateBinding, writeStoreBinding } from '../../dist/sites/binding.js';
import { closeLocalStores } from '../../dist/store/index.js';
import { asRole, coreErrorOf } from '../core/helpers.js';
import { cleanupAll, dbIn, makeWorkspace } from '../publish/helpers.js';
import { writePage } from '../sources/helpers.js';
import { requester } from './origin.js';
import { code, committed, seed, workspace } from './publisher.js';

after(cleanupAll);

async function configured(t, files) {
  const cwd = await makeWorkspace({ git: false, content: false });
  const contentRoot = path.join(cwd, 'content');
  const stateDir = path.join(cwd, '.foliwake');
  const config = {
    id: 'local',
    org: 'example',
    repository: null,
    codeRelease: 'auto',
    codeRoot: cwd,
    contentRoot,
    stateDir,
    dbPath: dbIn(cwd),
    sources: [
      {
        id: 'content',
        plugin: 'local-markdown',
        ownership: [{ kind: 'prefix', path: '/' }],
        settings: { root: contentRoot },
      },
    ],
    cache: { provider: 'none' },
    store: { endpoint: pathToFileURL(cwd).href, bucket: 'objects' },
    storageTarget: 'test',
    privateValues: { words: [], codeRoot: cwd, stateDir },
  };
  const store = createFilesystemStore({ root: path.join(cwd, 'objects') });
  await seed(store, cwd, files);
  const made = { createdAt: new Date().toISOString(), adopted: false };
  await writeStoreBinding(store, config, made);
  await writeStateBinding(config, made);
  await writePage(contentRoot, 'new.md', { id: 'new', title: 'New', pagePath: '/new' });
  const table = (text) => writeFile(path.join(contentRoot, 'moves.csv'), 'Source,Destination,Status\n' + text);
  const inventory = {};
  let get;
  for (const channel of ['live', 'preview']) {
    const server = await startOrigin({ port: 0, store, channel });
    const listener = requester(t, server);
    if (channel === 'live') get = listener;
    inventory[channel] = ['http://127.0.0.1:' + server.address().port];
  }
  const old = process.env.FOLIWAKE_REDIRECT_ORIGINS;
  process.env.FOLIWAKE_REDIRECT_ORIGINS = JSON.stringify({ local: inventory });
  const messages = [];
  let artifact;
  const runtime = {
    sites: async () => [config],
    siteSettings: async () => config,
    freshSiteSettings: async () => config,
    async openPublisher() {
      const { publisher } = await openSitePublisher({ config, contentRoot, sourceRoots: null, intent: 'use' });
      // Only Git capture is replaced. The fixture has already written this revision and its provenance.
      return { ...publisher, prepareCode: async () => ({ state: 'done', ...artifact }) };
    },
    runContent: (_id, request) => runContentOperation(config, request),
    logDetail: (message) => messages.push(message),
  };
  t.after(async () => {
    await closeCore(runtime);
    closeLocalStores();
    store.close();
    if (old === undefined) delete process.env.FOLIWAKE_REDIRECT_ORIGINS;
    else process.env.FOLIWAKE_REDIRECT_ORIGINS = old;
  });
  const caller = (role, keyMayCall) => coreRouter.createCaller({ runtime, grant: asRole('example', role), keyMayCall });
  const author = caller('author');
  const wait = async ({ id }) => {
    const result = await author.operations.wait({ site: 'local', id, until: 'commit', timeoutMs: 5000 });
    assert.equal(result.state, 'succeeded', JSON.stringify({ result, messages }));
    return result.result;
  };
  async function deploy(role, suffix, files) {
    artifact = await code(store, cwd, suffix, files);
    const result = await caller(role).code.deploy({ site: 'local', rev: artifact.sourceRevision.slice(4) });
    assert.equal(result.result, 'released', JSON.stringify({ result, messages }));
    assert.equal(result.codeRelease, artifact.codeRelease);
    assert.equal(result.siteRelease, result.release.siteRelease);
    return result;
  }
  return { caller, author, table, wait, get, deploy, config, store, inventory };
}

test('core checks selected rows, tests stored rules, compares releases and publishes a selection', async (t) => {
  const { caller, author, table, wait, get } = await configured(t);
  const site = 'local';
  const channel = 'preview';
  await table('/old,/new,301');
  const preview = await wait(await author.channels.preview({ site, pages: null, expect: { preview: null } }));
  assert.equal(preview.redirects.rows, 1);
  const expect = { preview: preview.siteRelease };
  await wait(await author.channels.publish({ site, pages: ['new'], expect }));
  assert.equal((await get('/old')).status, 404);
  const changes = await author.channels.changes({ site, ...expect, detail: true });
  assert.deepEqual(changes.detail.redirects, { added: 1, removed: 0, changed: 0, live: 0, preview: 1 });
  const input = { site, pages: [], includeRedirects: true, expect };
  const denied = caller('author', () => false);
  assert.equal((await coreErrorOf(denied.channels.publish(input))).coreError.code, 'KEY_FORBIDS');
  assert.equal((await coreErrorOf(caller('ci').redirects.check({ site, channel }))).coreError.code, 'ROLE_FORBIDS');
  assert.equal((await coreErrorOf(caller('ci').channels.publish(input))).coreError.code, 'ROLE_FORBIDS');
  await table('/gone,,410\n/old,/new,308\n/wrong,/missing,');
  const check = await author.redirects.check({ site, channel });
  assert.equal(check.omitted, 1);
  assert.equal(check.examples[0].at.row, 4);
  const address = '/old/?x=1';
  const prior = await author.redirects.test({ site, channel, address });
  assert.equal(prior.status, 301);
  assert.equal(prior.destination, '/new?x=1');
  await wait(await author.channels.publish(input));
  assert.equal((await get('/old')).status, 301);
  const next = await wait(await author.channels.preview(input));
  const diff = await author.channels.changes({ site, preview: next.siteRelease, detail: true });
  assert.deepEqual(diff.detail.redirects, { added: 1, removed: 0, changed: 1, live: 1, preview: 2 });
  await wait(
    await author.channels.publish({ ...input, expect: { preview: next.siteRelease }, acceptRedirectOmissions: true }),
  );
  assert.equal((await author.redirects.test({ site, channel: 'live', address: '/gone' })).status, 410);
  assert.equal((await get('/old')).status, 308);
});

test('a code-only migration grant cannot change the live redirects', async (t) => {
  const { publisher, publish, prepareCode, release, table } = await workspace(t);
  committed(await publish(committed(await publisher.preview()), ['new']));
  await table('/other,/new,');
  const code = await prepareCode('# new code\n');
  const preview = committed(await publisher.prepareMigration(code));
  const result = await publisher.commitMigration({ preview, mayPublishRedirects: false });
  committed(result);
  assert.equal(result.redirects.accepted, false);
  assert.match(result.redirects.message, /permission/);
  assert.equal((await release()).sr.code_release, code.codeRelease);
  assert.deepEqual([...(await release()).rules.keys()], ['/old']);
});

async function publishFirst(t, rows = '/old,/new,') {
  const context = await configured(t);
  const { author, wait, table } = context;
  await table(rows);
  const site = 'local';
  const { siteRelease: preview } = await wait(
    await author.channels.preview({ site, pages: null, expect: { preview: null } }),
  );
  const input = { site, pages: ['new'], includeRedirects: true, acceptRedirectOmissions: true, expect: { preview } };
  const { siteRelease: live } = await wait(await author.channels.publish(input));
  return { ...context, preview, live, site };
}

test('code deploy releases with confirmed live omissions, pending edits and a reviewed replacement', async (t) => {
  const { table, get, deploy } = await publishFirst(t, '/old,/new,\n/missing,/absent,');
  const same = await deploy('ci', '# same\n');
  assert.equal(same.release.redirects.accepted, true);
  assert.equal(same.release.redirects.omitted, 1);
  await table('/next,/new,\n/missing,/absent,');
  const omitted = await deploy('admin', '# omissions\n');
  assert.equal(omitted.release.redirects.accepted, false);
  assert.match(omitted.release.redirects.message, /omitted/);
  assert.equal((await get('/old')).status, 301);
  assert.equal((await get('/next')).status, 404);
  await table('/next,/new/?lang=en#top,308');
  const pending = await deploy('ci', '# pending\n');
  assert.equal(pending.release.redirects.accepted, false);
  assert.match(pending.release.redirects.message, /permission/);
  assert.equal((await get('/old')).status, 301);
  assert.equal((await get('/next')).status, 404);
  const released = await deploy('admin', '# accepted\n');
  assert.equal(released.release.redirects.accepted, true);
  assert.equal((await get('/old')).status, 404);
  const answer = await get('/next');
  assert.equal(answer.status, 308);
  assert.equal(answer.headers.location, '/new?lang=en#top');
});

test('removing the setting shows a removal in preview and an author can publish it after CI', async (t) => {
  const { site, deploy, author, get, wait } = await publishFirst(t);
  const result = await deploy('ci', '', { settings: 'version: 1\n' });
  assert.equal(result.rebuild.redirects.rows, 0);
  assert.equal((await get('/old')).status, 301);
  const preview = result.previewRelease;
  const diff = await author.channels.changes({ site, preview, detail: true });
  assert.deepEqual(diff.detail.redirects, { added: 0, removed: 1, changed: 0, live: 1, preview: 0 });
  await wait(await author.channels.publish({ site, pages: [], includeRedirects: true, expect: { preview } }));
  assert.equal((await get('/old')).status, 404);
});

test('a stopped reserve cannot hold a preview, a page publication, an unpublish or a full rollback', async (t) => {
  const { site, caller, author, wait, table, get, live, preview, config, inventory } = await publishFirst(t);
  const admin = caller('admin');
  const wrong = { live: inventory.preview, preview: inventory.live };
  process.env.FOLIWAKE_REDIRECT_ORIGINS = JSON.stringify({ local: wrong });
  const refresh = (id) => author.channels.preview({ site, pages: null, expect: { preview: id } }).then(wait);
  const same = await refresh(preview);
  assert.equal(same.redirects.accepted, true);
  await table('/other,/new,');
  await writePage(config.contentRoot, 'two.md', { id: 'two', title: 'Two', pagePath: '/two' });
  const fallback = await refresh(same.siteRelease);
  assert.equal(fallback.redirects.accepted, false);
  assert.match(fallback.redirects.message, /Kept/);
  const check = (address) => author.redirects.test({ site, address, channel: 'preview' });
  assert.equal((await check('/old')).status, 301);
  assert.equal((await check('/other')).status, 404);
  process.env.FOLIWAKE_REDIRECT_ORIGINS = JSON.stringify({ local: { ...wrong, preview: inventory.preview } });
  const next = await refresh(fallback.siteRelease);
  const input = { site, pages: ['two'], includeRedirects: true, expect: { preview: next.siteRelease } };
  const pages = await wait(await author.channels.publish(input));
  assert.equal(pages.redirects.accepted, false);
  assert.match(pages.redirects.message, /Kept/);
  assert.equal((await get('/two')).status, 200);
  assert.equal((await get('/old')).status, 301);
  const remove = { site, pages: ['new'], expect: { live: pages.siteRelease } };
  const off = await wait(await author.channels.unpublish(remove));
  assert.equal((await get('/new')).status, 404);
  assert.equal((await get('/old')).status, 404);
  await wait(await admin.channels.rollback({ site, to: live, expect: { live: off.siteRelease } }));
  assert.equal((await get('/old')).status, 301);
  assert.equal((await get('/two')).status, 404);
});

for (const operation of ['unpublish', 'code deploy']) {
  test('a damaged live object is left out and reported by ' + operation, async (t) => {
    const { site, live, store, author, wait, get, deploy } = await publishFirst(t);
    const release = await store.get('site-releases/' + live + '.json');
    const manifest = JSON.parse(release.body).redirects;
    const key = 'redirects/sha256/' + manifest.digest.slice(7);
    const { token } = await store.get(key);
    await store.putIfMatch(key, Buffer.from('broken'), token);
    assert.equal((await get('/old')).status, 503);
    const result =
      operation === 'unpublish'
        ? await wait(await author.channels.unpublish({ site, pages: ['new'], expect: { live } }))
        : (await deploy('ci', '# damaged\n')).release;
    assert.equal(result.redirects.accepted, false);
    assert.ok(result.redirects.errors > 0);
    assert.ok(result.warnings.includes(result.redirects.message));
    assert.match(result.redirects.message, /left out.*damaged/);
    assert.equal((await get('/new')).status, operation === 'unpublish' ? 404 : 200);
    assert.equal((await get('/old')).status, 404);
  });
}

test('code deploy rechecks live redirects when a new live listener fails', async (t) => {
  const { deploy, table, inventory, get } = await publishFirst(t);
  await table('/changed,/new,');
  const preview = inventory.preview;
  process.env.FOLIWAKE_REDIRECT_ORIGINS = JSON.stringify({ local: { preview, live: preview } });
  const result = await deploy('admin', '# new listener\n');
  assert.equal(result.rebuild.redirects.accepted, true);
  assert.equal(result.release.redirects.accepted, false);
  assert.match(result.release.redirects.message, /live listener/);
  assert.equal((await get('/old')).status, 301);
  assert.equal((await get('/changed')).status, 404);
});

test('an authorized deploy removing the setting leaves no redirect object on the release', async (t) => {
  const { deploy, store, get } = await publishFirst(t);
  const result = await deploy('admin', '', { settings: 'version: 1\n' });
  assert.equal(result.release.redirects.accepted, true);
  const release = await store.get('site-releases/' + result.siteRelease + '.json');
  assert.equal(Object.hasOwn(JSON.parse(release.body), 'redirects'), false);
  assert.equal((await get('/old')).status, 404);
});

test('CI can introduce the setting and leave the first readable table for an author', async (t) => {
  const { author, deploy, wait, table, get } = await configured(t, { settings: 'version: 1\n' });
  const site = 'local';
  const first = await wait(await author.channels.preview({ site, pages: null, expect: { preview: null } }));
  await wait(await author.channels.publish({ site, pages: ['new'], expect: { preview: first.siteRelease } }));
  await table('/first,/new,');
  const result = await deploy('ci', '# first table\n');
  assert.equal(result.rebuild.redirects.rows, 1);
  assert.equal(result.release.redirects.accepted, false);
  assert.match(result.release.redirects.message, /permission/);
  assert.equal((await get('/new')).status, 200);
  assert.equal((await get('/first')).status, 404);
  const expect = { preview: result.previewRelease };
  await wait(await author.channels.publish({ site, pages: [], includeRedirects: true, expect }));
  assert.equal((await get('/first')).status, 301);
});
