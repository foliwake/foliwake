import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';
import { folderReading } from '../../dist/collections/reading.js';
import { folderTables } from '../../dist/collections/table-source.js';
import { readLiveSiteBlocks, readMigrationSiteBlocks } from '../../dist/operations/site-content.js';
import { syncReaders } from '../../dist/operations/sync-readers.js';
import { syncRedirects } from '../../dist/redirects/sync.js';
import { closeLocalStores } from '../../dist/store/index.js';
import { cleanupAll, makeWorkspace } from '../publish/helpers.js';
import { committed, workspace } from './publisher.js';

after(cleanupAll);

test('a sync without redirects does not look up preview or reread live for a migration', async (t) => {
  const files = { settings: 'version: 1\n' };
  const { publisher, prepareCode, store } = await workspace(t, undefined, { files });
  committed(await publisher.preview());
  const live = await readLiveSiteBlocks(store);
  const pending = await prepareCode('# other code\n');
  const start = store.log.length;
  assert.deepEqual(await syncRedirects(store, live), {});
  const migration = await readMigrationSiteBlocks(store, pending.codeRelease, []);
  assert.equal(migration.redirects, undefined);
  const extra = store.log.slice(start).filter(([, key]) => !key.includes(pending.codeRelease));
  assert.deepEqual(extra, []);
});

for (const change of ['introduces', 'removes']) {
  test(`sync reserves the other channel's input when a migration ${change} redirects`, async (t) => {
    const root = await makeWorkspace({ git: false, content: false });
    const store = createFilesystemStore({ root: path.join(root, 'objects') });
    t.after(() => {
      closeLocalStores();
      store.close();
    });
    const config = {
      id: 'local',
      store: { endpoint: pathToFileURL(root).href, bucket: 'objects' },
      missingCredentials: [],
    };
    const plain = { settings: 'version: 1\n' };
    const adding = change === 'introduces';
    const files = adding ? plain : {};
    const { publisher, prepareCode, publish } = await workspace(t, undefined, { store, files });
    const preview = committed(await publisher.preview());
    committed(await publish(preview, ['new'], { includeRedirects: !adding }));
    const pending = await prepareCode('', adding ? {} : plain);
    if (adding) committed(await publisher.prepareMigration(pending));
    const blocks = adding
      ? () => readLiveSiteBlocks(store)
      : () => readMigrationSiteBlocks(store, pending.codeRelease, []);
    const readers = syncReaders(config, blocks);
    await readers.publishedPages({ live: null, preview: null });
    const result = await readers.siteBlocks();
    assert.deepEqual(
      result.redirects?.map((from) => from.path),
      ['moves.csv'],
    );
  });
}

test('waiting code whose table no snapshot has yet: the next sync asks for the table', async (t) => {
  const root = await makeWorkspace({ git: false, content: false });
  const store = createFilesystemStore({ root: path.join(root, 'objects') });
  t.after(() => {
    closeLocalStores();
    store.close();
  });
  const config = {
    id: 'local',
    store: { endpoint: pathToFileURL(root).href, bucket: 'objects' },
    missingCredentials: [],
  };
  const { publisher, prepareCode, publish } = await workspace(t, undefined, {
    store,
    files: { settings: 'version: 1\n' },
  });
  committed(await publish(committed(await publisher.preview()), ['new']));
  const settings = 'version: 1\nredirects:\n  from:\n    - path: not-there-yet.csv\n';
  const waiting = await publisher.prepareMigration(await prepareCode('', { settings }));
  committed(waiting);
  assert.equal(waiting.redirects.accepted, false);
  const readers = syncReaders(config, () => readLiveSiteBlocks(store));
  await readers.publishedPages({ live: null, preview: null });
  const { redirects } = await readers.siteBlocks();
  assert.deepEqual(
    redirects?.map((from) => from.path),
    ['not-there-yet.csv'],
  );
});

test('sync keeps the old and new inputs when a different source waits in preview', async (t) => {
  const tables = { ...folderReading(''), tables: () => folderTables(cwd, ['content', 'editorial']) };
  const redirects = { supportsFormat: async () => true, tables };
  const { cwd, publisher, publish, prepareCode, release, store } = await workspace(t, undefined, { redirects });
  await mkdir(path.join(cwd, 'editorial'));
  committed(await publish(committed(await publisher.preview()), ['new']));
  const settings = 'version: 1\nredirects:\n  from:\n    - source: editorial\n      path: moves.csv\n';
  const pending = await prepareCode('', { settings });
  const write = (source) => writeFile(path.join(cwd, 'editorial/moves.csv'), 'Source,Destination\n' + source + ',/new');
  await write('/waiting');
  const prepared = await readMigrationSiteBlocks(store, pending.codeRelease, []);
  assert.deepEqual(
    prepared.redirects.map((r) => r.source),
    ['content', 'editorial'],
  );
  committed(await publisher.prepareMigration(pending));
  const live = await readLiveSiteBlocks(store);
  const inputs = await syncRedirects(store, live);
  assert.deepEqual(
    inputs.redirects.map((r) => r.source),
    ['content', 'editorial'],
  );
  assert.deepEqual([...(await release('preview')).rules.keys()], ['/waiting']);
  await write('//elsewhere.example');
  const broken = await publisher.preview();
  assert.equal(broken.redirects.accepted, false);
  assert.deepEqual([...(await release('preview')).rules.keys()], ['/waiting']);
  await write('/later');
  committed(await publisher.preview({ pages: ['new'] }));
  assert.deepEqual([...(await release('preview')).rules.keys()], ['/waiting']);
  const preview = committed(await publisher.preview());
  assert.deepEqual([...(await release('preview')).rules.keys()], ['/later']);
  assert.deepEqual([...(await release()).rules.keys()], ['/old']);
  await write('/unreviewed');
  committed(await publisher.commitMigration({ preview, sourceRevision: pending.sourceRevision }));
  assert.deepEqual([...(await release()).rules.keys()], ['/later']);
});
