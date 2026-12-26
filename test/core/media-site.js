// Sites on local folder stores, or on the local SeaweedFS behind a proxy (`faulty`), with a real API listener over
// them, for the media catalog tests (media-*.test.js): each has its first code release, which binds it to its storage.
// Files go in through the files API, as a client sends them; core is called in process with a grant, or over HTTP with
// a sign-in key.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import sharp from 'sharp';

import { newRequestId, requestTime } from '../../dist/catalog/index.js';
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createCaller, createOperatorCaller } from '../../dist/core/index.js';
import { closeLocalStores, ensureBucket, openStore } from '../../dist/store/index.js';
import { OWNER, keyFor, startTestApi } from '../http/helpers.js';
import { makeProject } from '../publish/sites-helpers.js';
import { deleteTestBucket } from '../store/helpers.js';
import { faultProxy } from './fault-proxy.js';
import { finished, ok, seaweed } from './storage-move-site.js';

export const newRequest = () => newRequestId(requestTime(new Date()));

/** A PNG of its own colour, so that every one has other bytes. */
export const png = (width, height, background) =>
  sharp({ create: { width, height, channels: 3, background } })
    .png()
    .toBuffer();

/** A file as `media.create` names it. */
export const fileOf = (bytes, ext = 'png') => ({
  sha256: createHash('sha256').update(bytes).digest('hex'),
  bytes: bytes.length,
  ext,
});

/** A grant of a person in the default organisation. */
export const grantOf = (role, { sites = null, org = 'default', live = false } = {}) => ({
  principal: `test:${role}`,
  installation: false,
  memberships: [{ org, role, live, sites }],
});

/** `sources`: the sources of every site, instead of a folder of Markdown files. `files`: its files setting. */
async function onLocalFolders(project, sources, files) {
  const raw = JSON.parse(await readFile(project.file, 'utf8'));
  const endpoint = pathToFileURL(path.join(project.root, 'storage')).href;
  for (const site of raw.sites) site.storage = { endpoint, bucket: `site-${site.id}` };
  if (files !== undefined) for (const site of raw.sites) site.files = files;
  if (sources !== undefined) for (const site of raw.sites) site.sources = sources;
  await writeFile(project.file, JSON.stringify(raw, null, 2));
}

/** The project's buckets on SeaweedFS, made and deleted past the proxy. */
const bucketsOf = (project, ids) => ids.map((id) => ({ ...seaweed, bucket: project.site(id).store.bucket }));

export async function mediaSites({ ids = ['a', 'b'], faulty = false, sources, files } = {}) {
  const proxy = faulty ? await faultProxy(seaweed.endpoint) : null;
  const project = await makeProject(proxy ? { ids, endpoint: proxy.endpoint } : { ids });
  if (proxy === null) await onLocalFolders(project, sources, files);
  const buckets = proxy ? bucketsOf(project, ids) : [];
  for (const bucket of buckets) await ensureBucket(openStore(bucket), { create: true });
  const runtime = createCliRuntime({ configFile: project.file, contentFolder: null, debug: false });
  const operator = createOperatorCaller(runtime);
  for (const site of ids) ok(await finished(operator, await operator.code.prepare({ site })), 'prepare');
  const api = await startTestApi({ runtime });
  const key = await keyFor(api, OWNER);
  const upload = async (site, bytes, ext = 'png') => {
    const file = fileOf(bytes, ext);
    const response = await fetch(`${api.base}/api/sites/${site}/files/${file.sha256}.${ext}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${key}` },
      body: bytes,
    });
    assert.equal(response.status, 200, await response.text());
    return file;
  };
  return {
    project,
    proxy,
    operator,
    runtime,
    api,
    key,
    upload,
    as: (grant) => createCaller(runtime, { grant }),
    author: createCaller(runtime, { grant: grantOf('author') }),
    async close() {
      await api.close();
      await closeCore(runtime);
      closeLocalStores();
      for (const bucket of buckets) await deleteTestBucket(bucket).catch(() => {});
      await proxy?.close();
      await project.cleanup();
    },
  };
}

/** What a call answers, or the core error it is refused with, as another process prints it (media-process.js). */
export const settled = (work) => work.catch((error) => ({ refused: error.coreError ?? assert.fail(error) }));

/** The core error of a refused call. */
export const refusedWith = (work) =>
  work.then(
    (answer) => assert.fail(`not refused: ${JSON.stringify(answer)}`),
    (error) => error.coreError ?? assert.fail(error),
  );
