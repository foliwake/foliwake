// core sources.probe by an organisation admin follows the organisation rules of a stored entry
// (src/core/sites/tenant-rules.ts): a candidate may name only the site's own credential variables
// and no path on the server. A refused candidate contacts nothing and does not even look up
// whether the credential it names is set. The installation is not bound by these rules.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { createCaller, createOperatorCaller } from '../../dist/core/index.js';
import { coreErrorOf, memberOf } from '../core/helpers.js';
import { makeSite, removeDir, tempDir } from './helpers.js';

const dirs = [];
after(() => Promise.all(dirs.map(removeDir)));

/** A credential provider that records every name looked up; nothing is set. */
function recordingCredentials() {
  const asked = [];
  return { asked, resolve: async ({ name }) => (asked.push(name), null) };
}

/** Site `acme` of organisation `acme` with one local folder `content` and a folder `ge` not yet a source. */
async function fixture() {
  const dir = await tempDir('probe-tenant');
  dirs.push(dir);
  for (const folder of ['content', 'ge']) {
    await mkdir(path.join(dir, folder), { recursive: true });
    await writeFile(path.join(dir, folder, 'index.md'), `---\nid: ${folder}\ntitle: T\n---\n\n# T\n`);
  }
  const content = { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } };
  const configFile = path.join(dir, 'foliwake.config.json');
  const site = { ...makeSite({ dir, sources: [content] }), id: 'acme', configFile };
  const credentials = recordingCredentials();
  const runtime = {
    logDetail: () => {},
    sites: async () => [{ id: 'acme', org: 'acme', privateValues: { words: [] } }],
    siteSettings: async () => site,
    credentials,
  };
  return { runtime, credentials };
}

const drive = (serviceAccountKey) => ({
  id: 'lessons',
  plugin: 'google-drive-markdown',
  owns: ['/lessons'],
  settings: { auth: 'service-account', folderId: 'folder-0123456789', identity: 'file-id' },
  credentials: { serviceAccountKey },
});
const folder = { id: 'ge', plugin: 'local-markdown', owns: ['/ge'], settings: { root: './ge' } };

const orgAdmin = (runtime) => createCaller(runtime, { grant: memberOf('acme') });
const refusalOf = async (call) => (await coreErrorOf(call)).coreError?.code;

test("an organisation admin's candidate naming another's credential is refused, unread", async () => {
  const { runtime, credentials } = await fixture();
  for (const name of ['OTHERSITE__DRIVE_KEY', 'FOLIWAKE_GOOGLE_SA_KEY', 'ACME__']) {
    const call = orgAdmin(runtime).sources.probe({ site: 'acme', candidate: drive(name) });
    assert.equal(await refusalOf(call), 'FIELD_SERVER_OWNED', name);
  }
  assert.deepEqual(credentials.asked, [], 'not even whether it is set');
});

test("an organisation admin's candidate with a path on the server is refused, nothing contacted", async () => {
  const { runtime } = await fixture();
  const call = orgAdmin(runtime).sources.probe({ site: 'acme', candidate: folder });
  assert.equal(await refusalOf(call), 'FIELD_SERVER_OWNED');
});

test("an installation's good answer for the same candidate is not handed to an organisation admin", async () => {
  const { runtime } = await fixture();
  const input = { site: 'acme', candidate: folder };
  assert.equal((await createOperatorCaller(runtime).sources.probe(input)).connection.ok, true);
  assert.equal(await refusalOf(orgAdmin(runtime).sources.probe(input)), 'FIELD_SERVER_OWNED');
});

test("the site's own credential namespace and its saved sources stay open to its organisation admin", async () => {
  const { runtime, credentials } = await fixture();
  const own = await orgAdmin(runtime).sources.probe({ site: 'acme', candidate: drive('ACME__DRIVE_KEY') });
  assert.deepEqual(
    own.credentials.map((c) => [c.name, c.set]),
    [['ACME__DRIVE_KEY', false]],
  );
  assert.deepEqual([...new Set(credentials.asked)], ['ACME__DRIVE_KEY']);
  const saved = await orgAdmin(runtime).sources.probe({ site: 'acme', source: 'content' });
  assert.equal(saved.connection.ok, true, JSON.stringify(saved.connection));
});

test('the installation names any credential and any folder', async () => {
  const { runtime, credentials } = await fixture();
  const answer = await createOperatorCaller(runtime).sources.probe({ site: 'acme', candidate: drive('OTHERSITE__X') });
  assert.deepEqual(answer.fields, {});
  assert.deepEqual([...new Set(credentials.asked)], ['OTHERSITE__X']);
});
