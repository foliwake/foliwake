// A query of the media catalog writes nothing: no probe of an S3 storage, whose conditional writes only a change needs,
// and no record of one in the state directory (src/core/sites/bound-store.ts). Over the in-memory S3 endpoint, since a
// local folder is never probed.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createOperatorCaller } from '../../dist/core/index.js';
import { writeStateBinding, writeStoreBinding } from '../../dist/sites/binding.js';
import { startS3Server } from '../inspect/s3-server.js';
import { makeProject } from '../publish/sites-helpers.js';
import { newRequest, refusedWith } from './media-site.js';

const file = { sha256: '1'.repeat(64), bytes: 5, ext: 'png' };
const QUERIES = {
  list: {},
  resolve: { names: ['signs/arm'] },
  tree: {},
  tags: {},
  unused: {},
  createPlan: { files: [{ path: 'signs/arm', file }] },
  request: { request: newRequest() },
};
const OF_AN_ITEM = ['get', 'uses'];

let s3;
let project;
let runtime;
let media;
let stateDir;
before(async () => {
  s3 = await startS3Server();
  project = await makeProject({ ids: ['a'] });
  const raw = JSON.parse(await readFile(project.file, 'utf8'));
  Object.assign(raw.sites[0].storage, { endpoint: s3.endpoint, bucket: s3.bucket });
  await writeFile(project.file, JSON.stringify(raw));
  runtime = createCliRuntime({ configFile: project.file, contentFolder: null, debug: false });
  const site = await runtime.siteSettings('a');
  ({ stateDir } = site);
  const made = { createdAt: '2026-01-05T09:00:00Z', adopted: false };
  await writeStoreBinding(s3.store, site, made);
  await writeStateBinding(site, made);
  ({ media } = createOperatorCaller(runtime));
});
after(async () => {
  if (runtime) await closeCore(runtime);
  await project?.cleanup();
  await s3?.close();
});

test('no query sends a write to the storage or leaves a file in the state directory', async () => {
  const before = await readdir(stateDir, { recursive: true });
  for (const [name, input] of Object.entries(QUERIES)) await media[name]({ site: 'a', ...input });
  for (const name of OF_AN_ITEM) {
    const refused = await refusedWith(media[name]({ site: 'a', item: 'signs/arm' }));
    assert.equal(refused.code, 'MEDIA_ITEM_UNKNOWN', name);
  }
  const methods = new Set(s3.log.map(([method]) => method));
  assert.deepEqual(
    [...methods].filter((method) => !['GET', 'HEAD'].includes(method)),
    [],
  );
  assert.deepEqual(await readdir(stateDir, { recursive: true }), before);
});

test('a change still probes the storage first', async () => {
  await refusedWith(media.create({ site: 'a', request: newRequest(), path: 'signs/arm', file }));
  assert.ok(s3.count('PUT') > 0);
});
