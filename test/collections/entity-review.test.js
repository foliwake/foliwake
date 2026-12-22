// Bound pages and live operations (structured-content.md §6.7), and the tables of each preparation (§6.0). Code
// waiting in a migration preview introduces a collection that live code lacks: a reviewed publication of a page
// the preview bound is refused, although live code would build it without a binding; the commit of that migration
// makes the page live with its binding. Each preparation of one publisher makes its own table reader from the
// snapshots it pinned.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { folderReading, siteReading } from '../../dist/collections/reading.js';
import { folderTables } from '../../dist/collections/table-source.js';
import { createPublisher } from '../../dist/publish/index.js';
import { parseProjectConfig } from '../../dist/sites/config.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { secretMatcher } from '../../dist/tabular/site-secrets.js';
import { createWorkspace } from '../integration/helpers.js';

const T = { timeout: 120_000 };
const done = (result) => assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
const codeOf = (result) => result.error?.code ?? result.code;

const MODEL = {
  schema: 'foliwake-model/1',
  key: 'id',
  fields: [
    { name: 'id', type: 'string', public: true },
    { name: 'title', type: 'string', public: true },
  ],
  display: { label: 'title' },
};
const COLLECTION = {
  schema: 'foliwake-collection/1',
  model: 'event',
  from: { path: 'data/events.json' },
  rows: { acknowledge: 'every row of events is public' },
};
const ROWS = [{ id: 'qld-1859', title: 'Queensland' }];
const page = (id, body) => `---\nid: ${id}\npath: /${id}\ntitle: ${id}\n---\n\n# ${id}\n\n${body}\n`;

async function workspaceWith({ collections }) {
  const workspace = await createWorkspace();
  await mkdir(workspace.file('content/data'), { recursive: true });
  await workspace.write('content/data/events.json', JSON.stringify(ROWS));
  await workspace.write('content/history.md', page('history', 'In `events:qld-1859` it began.'));
  if (collections) await addCollections(workspace);
  await workspace.commit('site');
  return workspace;
}

async function addCollections(workspace) {
  await mkdir(workspace.file('models'), { recursive: true });
  await mkdir(workspace.file('collections'), { recursive: true });
  await workspace.write('models/event.json', JSON.stringify(MODEL));
  await workspace.write('collections/events.json', JSON.stringify(COLLECTION));
}

async function publisherOf(workspace, collections) {
  const store = createMemoryStore();
  const dbPath = path.join(workspace.cwd, '.foliwake', 'publisher.sqlite');
  const options = { store, dbPath, cwd: workspace.cwd, site: 'test', settleDelayMs: 5, collections };
  const publisher = await createPublisher(options);
  done(await publisher.init({ requestedBy: 'test' }));
  return { store, publisher };
}

test('a migration preview that binds a page: publishing it on live code is refused, its commit binds', T, async () => {
  const workspace = await workspaceWith({ collections: false });
  const { publisher } = await publisherOf(workspace, folderReading(workspace.file('content')));
  try {
    done(await publisher.publish({ pages: ['history', 'home'], requestedBy: 'test' }));
    await addCollections(workspace);
    await workspace.commit('collections in the new code');
    const prepared = await publisher.prepareCode({ requestedBy: 'test' });
    done(prepared);
    const migration = await publisher.prepareMigration({ codeRelease: prepared.codeRelease, requestedBy: 'test' });
    done(migration);

    const expect = { preview: migration.siteRelease };
    // Live code has no collection `events`: the page was reviewed under code that does not go live with it.
    const reviewed = await publisher.publish({ pages: ['history'], requestedBy: 'test', expect });
    assert.equal(codeOf(reviewed), 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(reviewed));
    assert.match(reviewed.error?.message ?? reviewed.message, /has no collection "events"/);
    done(await publisher.commitMigration({ preview: migration.siteRelease, requestedBy: 'test' }));
  } finally {
    publisher.close();
    await workspace.remove();
  }
});

test('each preparation of one publisher reads its tables from the snapshots it pinned', T, async () => {
  const workspace = await workspaceWith({ collections: true });
  const pinned = [];
  const reading = {
    tables(inputs) {
      pinned.push(inputs);
      return folderTables(workspace.file('content'));
    },
    secrets: async () => secretMatcher([]),
  };
  const { publisher } = await publisherOf(workspace, reading);
  const input = (snapshot, sequence) => ({ snapshot, sequence, revision: null, selected_at: '2026-12-20T12:00:00Z' });
  try {
    done(await publisher.preview({ requestedBy: 'test', inputs: { content: input(`ss_${'a'.repeat(26)}`, 1) } }));
    await workspace.write('content/data/events.json', JSON.stringify([{ id: 'qld-1859', title: 'Queensland, now' }]));
    done(await publisher.preview({ requestedBy: 'test', inputs: { content: input(`ss_${'b'.repeat(26)}`, 2) } }));
    assert.deepEqual(
      pinned.map((inputs) => inputs.content.sequence),
      [1, 2],
      'a reader per preparation, with its own inputs',
    );
  } finally {
    publisher.close();
    await workspace.remove();
  }
});

/** A site as the configuration resolves it: storage keys named by variables, a source with a credential. */
async function resolvedSite(env) {
  const storage = {
    endpoint: 'https://s3.example',
    bucket: 'b-bucket',
    accessKeyEnv: 'SITE_S3_KEY',
    secretKeyEnv: 'SITE_S3_SECRET',
  };
  const source = { id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } };
  const hosts = { stateDir: './.foliwake', liveHosts: ['a.example'], previewBaseHost: 'preview.a.example' };
  const entry = { id: 'a', code: { root: '.', repository: null }, sources: [source], storage, ...hosts };
  const config = await parseProjectConfig({
    raw: { version: 1, sites: [entry] },
    file: '/x/foliwake.config.json',
    env: { ...env },
  });
  const site = config.sites.get('a');
  // A source credential, as a plugin that declares one is configured with (local-markdown declares none).
  return { ...site, sources: [{ ...site.sources[0], credentials: { token: 'EVENTS_TOKEN' } }] };
}

for (const variable of ['EVENTS_TOKEN', 'SITE_S3_SECRET']) {
  test(
    `a credential rotated between two previews of one publisher is checked at the second (${variable})`,
    T,
    async () => {
      const workspace = await workspaceWith({ collections: true });
      const env = { EVENTS_TOKEN: 'tok-old-0000', SITE_S3_KEY: 'key-old-0000', SITE_S3_SECRET: 'sec-old-0000' };
      const site = await resolvedSite(env);
      const reading = { ...siteReading(site, env), tables: () => folderTables(workspace.file('content')) };
      const { publisher } = await publisherOf(workspace, reading);
      try {
        await workspace.write('content/data/events.json', JSON.stringify([{ id: 'qld-1859', title: 'tok-new-1111' }]));
        const first = await publisher.preview({ requestedBy: 'test' });
        done(first);
        assert.equal(first.leftOut?.some((p) => p.page === 'history') ?? false, false);
        env[variable] = 'tok-new-1111';
        const second = await publisher.preview({ requestedBy: 'test' });
        const left = second.leftOut.find((p) => p.page === 'history');
        assert.equal(left.diagnostics[0].code, 'COLLECTION_SECRET');
        assert.ok(!JSON.stringify(second).includes('tok-new-1111'));
      } finally {
        publisher.close();
        await workspace.remove();
      }
    },
  );
}
