import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import { folderReading } from '../../dist/collections/reading.js';
import { folderTables } from '../../dist/collections/table-source.js';
import { readLiveSiteBlocks, readMigrationSiteBlocks } from '../../dist/operations/site-content.js';
import { syncRedirects } from '../../dist/redirects/sync.js';
import { cleanupAll } from '../publish/helpers.js';
import { committed, workspace } from './publisher.js';

after(cleanupAll);

test('sync keeps the old and new inputs when a different source waits in preview', async (t) => {
  const tables = { ...folderReading(''), tables: () => folderTables(cwd, ['content', 'editorial']) };
  const redirects = { delivery: async () => true, tables };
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
