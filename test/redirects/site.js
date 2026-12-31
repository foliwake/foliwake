import '../isolate-ledger.js';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { pathToFileURL } from 'node:url';
import { startOrigin } from '@foliwake/origin/server';
import { createFilesystemStore, DATABASE_FILE } from '@foliwake/versioned-repository/store/filesystem';
import { coreRouter } from '../../dist/core/router.js';
import { closeCore } from '../../dist/core/operations/executor-of.js';
import { openSitePublisher } from '../../dist/operations/site-content.js';
import { runContentOperation } from '../../dist/operations/content-operation.js';
import { writeStateBinding, writeStoreBinding } from '../../dist/sites/binding.js';
import { closeLocalStores } from '../../dist/store/index.js';
import { asRole } from '../core/helpers.js';
import { dbIn, makeWorkspace } from '../publish/helpers.js';
import { writePage } from '../sources/helpers.js';
import { requester } from './origin.js';
import { code, seed } from './publisher.js';

export async function configured(t, files) {
  const cwd = await makeWorkspace({ git: false, content: false });
  const contentRoot = path.join(cwd, 'content');
  const stateDir = path.join(cwd, '.foliwake');
  const config = {
    id: 'local',
    org: 'example',
    liveHosts: ['www.example.com'],
    previewBaseHost: 'preview.example.com',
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
  return { caller, author, table, wait, get, deploy, config, store, inventory, runtime, messages };
}

export async function publishFirst(t, rows = '/old,/new,') {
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

export function state(config) {
  const objects = path.join(config.codeRoot, config.store.bucket, DATABASE_FILE);
  return [snapshot(config.dbPath), snapshot(objects)].join('\n');
}

function snapshot(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
    return JSON.stringify(tables.map(({ name }) => db.prepare('SELECT * FROM "' + name + '"').all()));
  } finally {
    db.close();
  }
}
