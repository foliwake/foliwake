// sites.create's template with the one-command image's defaults: a local folder per site
// (`file:///…`, no keys) and each site's own preview-token name (`{SITE}__PREVIEW_TOKEN`);
// a failed creation removes the local folder it made.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { parseProvisioning, provisioningProblems, siteEntryOf } from '../../dist/sites/provisioning.js';
import { removeCreatedBucket } from '../../dist/operations/site-creation.js';
import { closeLocalStores, ensureBucket, openStore } from '../../dist/store/index.js';

const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-provisioning-local-')));
after(() => {
  closeLocalStores();
  rmSync(tmp, { recursive: true, force: true });
});

const local = { sitesDir: 'sites', stateDir: 'state', storage: { endpoint: 'file:///data/storage', bucket: 'foliwake-{org}-{site}', createBucket: true }, previewTokenEnv: '{SITE}__PREVIEW_TOKEN' };

test('a local folder template: valid without keys; an entry with the folder, no key names, the site\'s own token name', () => {
  assert.deepEqual(provisioningProblems(local, true), []);
  const entry = siteEntryOf(parseProvisioning(local), { site: 'my-test', org: 'default', repository: null });
  assert.deepEqual(entry.storage, { endpoint: 'file:///data/storage', bucket: 'foliwake-default-my-test', region: 'us-east-1' });
  assert.equal(entry.previewTokenEnv, 'MY_TEST__PREVIEW_TOKEN');
});

test('refusals: keys with a local folder, a bad folder URL, S3 without keys, a bad token pattern', () => {
  const problems = (change) => provisioningProblems({ ...local, ...change, storage: { ...local.storage, ...change.storage } }, true).join('\n');
  assert.match(problems({ storage: { accessKeyEnv: 'A', secretKeyEnv: 'B' } }), /local folder \(file:\) needs no key/);
  assert.match(problems({ storage: { endpoint: 'file:///' } }), /absolute folder URL/);
  assert.match(problems({ storage: { endpoint: 'file://host/x' } }), /absolute folder URL/);
  assert.match(problems({ storage: { endpoint: 'https://s3.example' } }), /accessKeyEnv must be an environment variable name/);
  assert.match(problems({ storage: { endpoint: 'ftp://x' } }), /http\(s\) URL or a local folder/);
  assert.match(problems({ previewTokenEnv: '{SITE}-TOKEN' }), /previewTokenEnv must be an environment variable name/);
  assert.deepEqual(provisioningProblems({ ...local, storage: { endpoint: 'https://s3.example', bucket: 'f-{site}', accessKeyEnv: 'A', secretKeyEnv: 'B' }, previewTokenEnv: 'FOLIWAKE_PREVIEW_TOKEN' }, true), [], 'S3 and a fixed name stay valid');
});

test('rollback: removeCreatedBucket removes the local folder this creation made (closing its database)', async () => {
  const endpoint = pathToFileURL(path.join(tmp, 'storage')).href;
  const store = { endpoint, bucket: 'foliwake-default-gone', region: 'us-east-1', accessKeyId: '', secretAccessKey: '' };
  const opened = openStore(store);
  await ensureBucket(opened, { create: true });
  await opened.putCreateOnly('site.json', Buffer.from('{}'), 'application/json');
  const root = path.join(tmp, 'storage', 'foliwake-default-gone');
  assert.ok(existsSync(root));
  await removeCreatedBucket({ store });
  assert.equal(existsSync(root), false);
  await assert.rejects(openStore(store).get('site.json'), (e) => e.kind === 'missing_bucket', 'gone, and not reopened by the old connection');
});
