// `foliwake site set files.*` (core sites.update over the site database): a site's `files.limits` is stored with
// its entry and seen by the next read without a restart; a limit above the installation's ceiling (the server
// file's top-level `files`) is refused, naming the ceiling; the operator raises the ceiling in that file.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { after, test } from 'node:test';

import { createCaller, createOperatorCaller } from '../../dist/core/index.js';
import { fileLimitsStatus } from '../../dist/core/sites/file-status.js';
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeSiteStores } from '../../dist/sites/store/open.js';
import { hostedServer } from '../sites/sites-database-helpers.js';

after(() => closeSiteStores());

const MB = 1024 * 1024;
const orgAdmin = (org) => ({
  principal: `account:${org}-admin`,
  installation: false,
  memberships: [{ org, role: 'admin', live: true, sites: null }],
});
const withAudio = (entry, maxBytes) => ({ ...entry, files: { limits: { audio: { maxBytes } } } });

async function server() {
  const { file } = await hostedServer();
  return { file, runtime: createCliRuntime({ configFile: file, contentFolder: null, debug: false }) };
}

async function setInstallationFiles(file, files) {
  const raw = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, `${JSON.stringify({ ...raw, files }, null, 2)}\n`);
}

test('an organisation admin sets files.limits; the runtime sees the effective limit at once', async () => {
  const { runtime } = await server();
  const core = createCaller(runtime, { grant: orgAdmin('gadget') });
  const { entry, revision } = await core.sites.get({ site: 'gadget' });
  assert.equal((await runtime.siteSettings('gadget')).data, undefined, 'no files setting: nothing changes');
  assert.equal(await fileLimitsStatus(runtime, 'gadget'), null);
  await core.sites.update({ site: 'gadget', expect: { revision }, entry: withAudio(entry, 100 * MB) });
  const { data } = await runtime.siteSettings('gadget');
  assert.deepEqual(data.limits.audio, { maxBytes: 100 * MB, siteMaxBytes: 100 * MB, ceilingBytes: 200 * MB });
  const status = await fileLimitsStatus(runtime, 'gadget');
  assert.deepEqual(status.limits.audio, {
    maxBytes: 100 * MB,
    siteMaxBytes: 100 * MB,
    defaultBytes: 20 * MB,
    ceilingBytes: 200 * MB,
    overWorkerCeiling: false,
  });
  assert.equal(status.maxReleaseBytes, 50 * MB);
  assert.equal(status.releaseCeilingBytes, 1024 * MB);
});

test('above the installation ceiling is refused with the ceiling named; the operator raises the ceiling', async () => {
  const { file, runtime } = await server();
  const core = createOperatorCaller(runtime);
  const { entry, revision } = await core.sites.get({ site: 'gadget' });
  await assert.rejects(
    core.sites.update({ site: 'gadget', expect: { revision }, entry: withAudio(entry, 300 * MB) }),
    (error) => {
      assert.equal(error.coreError.code, 'SITE_CONFIG_INVALID');
      const messages = error.coreError.fields.map((field) => field.message).join('\n');
      assert.match(messages, /files\.limits\.audio\.maxBytes" must be a whole number of bytes from 1 to 209715200/);
      assert.match(messages, /this installation's ceiling/);
      return true;
    },
  );
  await setInstallationFiles(file, { limits: { audio: { maxBytes: 1024 * MB } } });
  const saved = await core.sites.update({ site: 'gadget', expect: { revision }, entry: withAudio(entry, 300 * MB) });
  assert.equal(saved.revision, revision + 1);
  assert.equal((await runtime.siteSettings('gadget')).data.limits.audio.ceilingBytes, 1024 * MB);
});
