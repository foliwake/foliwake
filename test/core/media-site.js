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

import {
  CATALOG_KINDS,
  kindOfExt,
  newItemId,
  newRequestId,
  openSiteCatalog,
  requestTime,
} from '../../dist/catalog/index.js';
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

/**
 * An item over `bytes` of a kind that is no picture, put into the storage and the catalog past every upload:
 * `original` makes it a file that is only downloaded. `stored`: the bytes the storage has in their place, or null.
 * `request`: whose time is that of the version.
 */
export async function placed(
  t,
  at,
  bytes,
  { ext = 'fwdl', original, stored = bytes, site = 'a', request = newRequest() } = {},
) {
  const { store: config, storageTarget, stateDir, dbPath } = await t.runtime.siteSettings(site);
  const store = openStore(config);
  const kind = kindOfExt(ext);
  const file = { ...fileOf(bytes, ext), class: CATALOG_KINDS.get(kind).class, ...(original ? { original } : {}) };
  if (stored !== null) await store.putCreateOnly(`media/${file.sha256}.${ext}`, stored);
  const id = newItemId({ org: 'default', site });
  const change = { op: 'item.create', item: id, kind, path: at, title: at.split('/').at(-1), version: file };
  const catalog = openSiteCatalog({ org: 'default', id: site, store, storageTarget, stateDir, dbPath });
  await catalog.write((writer) => writer.commit({ id: request, by: 'test', changes: [change] }));
  return { id, file };
}

/** A grant of a person in the default organisation. */
export const grantOf = (role, { sites = null, org = 'default', live = false } = {}) => ({
  principal: `test:${role}`,
  installation: false,
  memberships: [{ org, role, live, sites }],
});

/**
 * `sources`: the sources of every site, instead of a folder of Markdown files; `files`: the setting `files` of a site,
 * by its id.
 */
async function onLocalFolders(project, sources, files) {
  const raw = JSON.parse(await readFile(project.file, 'utf8'));
  const endpoint = pathToFileURL(path.join(project.root, 'storage')).href;
  for (const site of raw.sites) site.storage = { endpoint, bucket: `site-${site.id}` };
  if (sources !== undefined) for (const site of raw.sites) site.sources = sources;
  for (const site of raw.sites) if (files[site.id] !== undefined) site.files = files[site.id];
  await writeFile(project.file, JSON.stringify(raw, null, 2));
}

/** The project's buckets on SeaweedFS, made and deleted past the proxy. */
const bucketsOf = (project, ids) => ids.map((id) => ({ ...seaweed, bucket: project.site(id).store.bucket }));

export async function mediaSites({ ids = ['a', 'b'], faulty = false, sources, files = {} } = {}) {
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
  /** `files`: where it is sent, `files` as for a source or `media/files` for the catalog. */
  const upload = async (site, bytes, ext = 'png', files = 'files') => {
    const file = fileOf(bytes, ext);
    const response = await fetch(`${api.base}/api/sites/${site}/${files}/${file.sha256}.${ext}`, {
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
