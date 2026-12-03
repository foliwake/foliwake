// A site listed in the project file (`foliwake api serve` of a local project) follows the same
// organisation rules as one in the site database: its organisation admin adds no source with a path
// on the server or another namespace's credential, and switches on no source the rules would refuse.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { createCaller, createOperatorCaller } from '../../dist/core/index.js';
import { memberOf } from '../core/helpers.js';
import { pluginEnv } from '../sites/sites-database-helpers.js';
import { removeDir, tempDir } from './helpers.js';

const dirs = [];
const savedPlugins = process.env.FOLIWAKE_PLUGINS;
after(async () => {
  if (savedPlugins === undefined) delete process.env.FOLIWAKE_PLUGINS;
  else process.env.FOLIWAKE_PLUGINS = savedPlugins;
  await Promise.all(dirs.map(removeDir));
});

/** A source of a plugin this server cannot load: its settings cannot be told apart. */
const unknown = {
  id: 'legacy',
  plugin: 'not-installed',
  owns: ['/legacy'],
  settings: { root: '/srv/x' },
  enabled: false,
};

/** Site `a` (organisation `default`) in a project file, with a working folder and a disabled unknown source. */
async function fileProject() {
  const dir = await tempDir('file-tenant');
  dirs.push(dir);
  await mkdir(path.join(dir, 'content'), { recursive: true });
  // Core loads the plugin registry from the process environment, as a server does.
  process.env.FOLIWAKE_PLUGINS = (await pluginEnv(dir)).FOLIWAKE_PLUGINS;
  const site = {
    id: 'a',
    code: { root: '.', repository: null },
    sources: [{ id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } }, unknown],
    storage: { endpoint: 'http://127.0.0.1:8333', bucket: `foliwake-test-never-${process.pid}` },
    stateDir: './state',
    liveHosts: ['a.localhost'],
    previewBaseHost: 'preview.a.localhost',
  };
  const file = path.join(dir, 'foliwake.config.json');
  await writeFile(file, `${JSON.stringify({ version: 1, sites: [site] }, null, 2)}\n`);
  return { file, runtime: createCliRuntime({ configFile: file, contentFolder: null, debug: false }) };
}

const drive = (serviceAccountKey) => ({
  id: 'lessons',
  plugin: 'google-drive-markdown',
  owns: ['/lessons'],
  settings: { auth: 'service-account', folderId: 'folder-0123456789', identity: 'file-id' },
  credentials: { serviceAccountKey },
});
const folder = { id: 'ge', plugin: 'local-markdown', owns: ['/ge'], settings: { root: '/srv/other-org/content' } };

const codeOf = (promise) =>
  promise.then(
    () => 'accepted',
    (error) => error.coreError?.code ?? String(error),
  );

async function revisionOf(core) {
  return (await core.sources.probe({ site: 'a', source: 'content' })).revision;
}

test('an organisation admin adds no server path and no other credential to a file site', async () => {
  const { file, runtime } = await fileProject();
  const admin = createCaller(runtime, { grant: memberOf('default') });
  const revision = await revisionOf(admin);
  const before = await readFile(file, 'utf8');
  const add = (entry) => codeOf(admin.sources.add({ site: 'a', entry, expect: { revision } }));
  assert.equal(await add(folder), 'FIELD_SERVER_OWNED');
  for (const name of ['OTHER__DRIVE_KEY', 'FOLIWAKE_GOOGLE_SA_KEY'])
    assert.equal(await add(drive(name)), 'FIELD_SERVER_OWNED', name);
  assert.equal(await readFile(file, 'utf8'), before, 'nothing written');
  assert.equal(await add(drive('A__DRIVE_KEY')), 'accepted', "the site's own namespace");
});

test('an organisation admin switches on no source the rules refuse; the installation does', async () => {
  const { runtime } = await fileProject();
  const admin = createCaller(runtime, { grant: memberOf('default') });
  assert.equal(await codeOf(admin.sources.enable({ site: 'a', source: 'legacy' })), 'FIELD_SERVER_OWNED');
  const operator = createOperatorCaller(runtime);
  assert.equal((await operator.sources.enable({ site: 'a', source: 'legacy' })).enabled, true);
});
