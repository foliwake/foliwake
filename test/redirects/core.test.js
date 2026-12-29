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
import { runContentOperation } from '../../dist/operations/content-operation.js';
import { writeStateBinding, writeStoreBinding } from '../../dist/sites/binding.js';
import { closeLocalStores } from '../../dist/store/index.js';
import { asRole, coreErrorOf } from '../core/helpers.js';
import { cleanupAll, dbIn, makeWorkspace } from '../publish/helpers.js';
import { writePage } from '../sources/helpers.js';
import { requester } from './origin.js';
import { committed, seed, workspace } from './publisher.js';

after(cleanupAll);

async function configured(t) {
  const cwd = await makeWorkspace({ git: false, content: false });
  const contentRoot = path.join(cwd, 'content');
  const stateDir = path.join(cwd, '.foliwake');
  const config = {
    id: 'local',
    org: 'example',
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
  await seed(store, cwd);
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
  const runtime = {
    sites: async () => [config],
    siteSettings: async () => config,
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
  return { caller, author, table, wait, get };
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
  assert.equal(result.code, 'PUBLISH_BAD_REQUEST');
  assert.deepEqual([...(await release()).rules.keys()], ['/old']);
});
