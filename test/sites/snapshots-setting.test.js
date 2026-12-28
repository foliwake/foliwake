// The site setting `snapshots` (src/sources/snapshot-retention.ts): its bounds, checked by the loader for the file and
// for the site database alike, and what the resolved site holds of it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { ConfigError, loadProjectConfig, selectSite } from '../../dist/sites/config.js';
import { writeSites } from '../../dist/sites/site-writes.js';
import { closeSiteStores, serverDatabaseFile } from '../../dist/sites/store/open.js';
import { SqliteSiteStore } from '../../dist/sites/store/sqlite.js';
import { REPO, removeDir, tempDir } from '../sources/helpers.js';
import { hostedServer } from './sites-database-helpers.js';

const dirs = [];
after(async () => {
  closeSiteStores();
  await Promise.all(dirs.map(removeDir));
});

async function load(snapshots) {
  const dir = await tempDir('snapshots-setting');
  dirs.push(dir);
  const site = {
    id: 'a',
    code: { root: './code', repository: null },
    sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }],
    storage: { endpoint: 'http://127.0.0.1:8333', bucket: 'foliwake-a' },
    stateDir: './state',
    liveHosts: ['a.localhost'],
    previewBaseHost: 'preview.a.localhost',
    ...(snapshots === undefined ? {} : { snapshots }),
  };
  const file = path.join(dir, 'foliwake.config.json');
  await writeFile(file, JSON.stringify({ version: 1, sites: [site] }));
  return loadProjectConfig({ file, env: {} });
}

const REFUSED = [
  [[], /"snapshots" must be an object/],
  [null, /"snapshots" must be an object/],
  [{ days: 3 }, /unknown key "snapshots\.days"/],
  ...[0, 6, -1, 7.5, 3651, '30', 'Forever', null].map((keepDays) => [
    { keepDays },
    /"snapshots\.keepDays" must be a whole number from 7 to 3650, or "forever"/,
  ]),
  ...[0, 1001, 'forever'].map((keepLast) => [
    { keepLast },
    /"snapshots\.keepLast" must be a whole number from 1 to 1000/,
  ]),
];

test('the setting reaches the site as written; without it the site has none', async () => {
  assert.equal(selectSite(await load(undefined), 'a').snapshots, undefined);
  for (const value of [{}, { keepDays: 7, keepLast: 1 }, { keepDays: 3650, keepLast: 1000 }, { keepDays: 'forever' }]) {
    assert.deepEqual(selectSite(await load(value), 'a').snapshots, value);
  }
});

test('anything else is refused by the loader', async () => {
  for (const [value, message] of REFUSED) {
    const error = await load(value).then(
      () => null,
      (e) => e,
    );
    assert.ok(error instanceof ConfigError, `${JSON.stringify(value)}: ${error}`);
    assert.match(error.problems.join('\n'), message);
  }
});

test('the site database takes it with the same rules', async () => {
  const { file, env } = await hostedServer();
  const store = new SqliteSiteStore(serverDatabaseFile(file));
  const { entry, revision } = await store.get('gadget');
  const write = (snapshots) => {
    const writes = [{ id: 'gadget', entry: { ...structuredClone(entry), snapshots }, expect: { revision } }];
    return writeSites({ configFile: file, store, writes, actor: 'test', action: 'update', env });
  };
  await assert.rejects(write({ keepDays: 6 }), ConfigError);
  await write({ keepDays: 'forever' });
  assert.deepEqual((await store.get('gadget')).entry.snapshots, { keepDays: 'forever' });
});

test('source gc says the values in force and where they come from; it needs no storage keys', async () => {
  const { file, env } = await hostedServer();
  const run = (...args) => {
    const command = ['src/cli/foliwake.js', ...args, '--config', file, '--site', 'gadget'];
    const options = { cwd: REPO, env: { ...process.env, ...env, NODE_NO_WARNINGS: '1' }, encoding: 'utf8' };
    const { status, stdout, stderr } = spawnSync(process.execPath, command, options);
    assert.equal(status, 0, stdout + stderr);
    return stdout;
  };
  assert.match(run('source', 'gc'), /keepDays 30 \(the default\), keepLast 3 \(the default\)\./);
  run('site', 'set', 'snapshots.keepDays', 'forever');
  const set = run('source', 'gc');
  assert.match(set, /keepDays forever \(set for this site\), keepLast 3 \(the default\)\./);
  assert.match(set, /young: everything else: keepDays is forever/);
  run('site', 'set', 'snapshots', '--unset');
  assert.match(run('source', 'gc'), /keepDays 30 \(the default\)/);
});
