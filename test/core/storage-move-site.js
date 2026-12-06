// A server with two live sites in a site database, for the storage move tests (storage-move*.test.js): site
// `a` on a local folder, site `b` on the local SeaweedFS. Both have release 1, synced sources, a preview
// and every page published. Moves go to fresh SeaweedFS buckets (named key variables, test keys only) or
// to a folder of the installation. Helpers read whole buckets, serve a page from a store, and run core.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { startOrigin } from '@foliwake/origin/server';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createOperatorCaller } from '../../dist/core/index.js';
import { bucketAdmin } from '../../dist/store/bucket-admin.js';
import { ensureBucket, openStore } from '../../dist/store/index.js';
import { makeProject } from '../publish/sites-helpers.js';
import { localStoreConfig } from '../store/helpers.js';
import { moveSitesIntoStore } from '../sites/sites-database-helpers.js';

export const seaweed = localStoreConfig();
/** The key variables S3 targets name; their values are the local SeaweedFS test keys. */
export const KEY_ID_ENV = 'E2B_MOVE_KEY_ID';
export const SECRET_ENV = 'E2B_MOVE_SECRET';
export const KEY_VALUES = [seaweed.accessKeyId, seaweed.secretAccessKey];

const reachable = await fetch(seaweed.endpoint, { signal: AbortSignal.timeout(1500) }).then(
  () => true,
  () => false,
);
export const skipStore =
  process.env.FOLIWAKE_SKIP_STORE === '1' || process.env.FOLIWAKE_S3_ENDPOINT || !reachable
    ? 'local SeaweedFS not reachable, FOLIWAKE_SKIP_STORE=1, or FOLIWAKE_S3_ENDPOINT set'
    : false;

export const s3Target = (bucket) => ({
  kind: 'other',
  endpoint: seaweed.endpoint,
  region: 'us-east-1',
  bucket,
  keyIdEnv: KEY_ID_ENV,
  secretEnv: SECRET_ENV,
});

/** A fresh, empty SeaweedFS bucket; `made` collects them for the cleanup. */
export async function freshBucket(made) {
  const bucket = `foliwake-test-e2b-${randomBytes(5).toString('hex')}`;
  made.push(bucket);
  await ensureBucket(openStore({ ...seaweed, bucket }), { create: true });
  return bucket;
}

export const s3Config = (bucket) => ({ ...seaweed, bucket });

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Every key of a bucket and the SHA-256 of its bytes (`site.json` and test files left out). */
export async function snapshotOf(config) {
  const admin = bucketAdmin(config);
  const out = {};
  for await (const page of admin.list()) {
    for (const { key } of page) {
      if (key === 'site.json' || key.startsWith('_probe/')) continue;
      out[key] = sha256(await admin.read(key));
    }
  }
  return out;
}

export async function readJsonKey(config, key) {
  const got = await openStore(config).get(key);
  return got.status === 'ok' ? JSON.parse(got.body.toString('utf8')) : null;
}

function get(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, headers: { host: 'a.localhost' } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, bytes: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** A live page as an origin on this store serves it. */
export async function servedPage(config, site, pathname = '/') {
  const server = await startOrigin({ store: openStore(config), site, port: 0, log() {} });
  try {
    return await get(server.address().port, pathname);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

export async function withCore(file, fn, options = {}) {
  const runtime = createCliRuntime({ configFile: file, contentFolder: null, debug: false, ...options });
  const logs = [];
  const logged = { ...runtime, logDetail: (line) => logs.push(line) };
  try {
    return await fn(createOperatorCaller(logged), logged, logs);
  } finally {
    await closeCore(logged);
  }
}

export const finished = (core, operation) =>
  core.operations.wait({ site: operation.site, id: operation.id, until: 'commit', timeoutMs: 600_000 });

export function ok(operation, what) {
  assert.equal(operation.state, 'succeeded', `${what}: ${JSON.stringify(operation.error)}`);
  return operation;
}

/** An edit of the site's help page (its local Markdown folder), so a preview has something new. */
export async function editContent(root, site) {
  const file = path.join(root, `${site}-content`, 'help.md');
  await writeFile(file, `${await readFile(file, 'utf8')}\nEdited ${randomBytes(4).toString('hex')}.\n`);
}

/** A preview of everything and a publication of every page (`root`: edited first); answers the release. */
export async function previewAndPublish(core, site, root = null) {
  if (root) await editContent(root, site);
  const status = await core.sites.status({ site });
  const previewed = ok(
    await finished(
      core,
      await core.channels.preview({ site, pages: null, expect: { preview: status.preview?.site_release ?? null } }),
    ),
    'preview',
  );
  const preview = previewed.result.siteRelease;
  const select = { folders: ['/'] };
  const published = ok(
    await finished(core, await core.channels.publish({ site, select, expect: { preview } })),
    'publish',
  );
  return published.result.siteRelease;
}

async function makeLive(core, site) {
  ok(await finished(core, await core.code.prepare({ site })), 'prepare');
  const sync = await core.sources.sync({ site, target: { all: true }, allowWorkingFolder: true });
  ok(await finished(core, sync), 'sync');
  return previewAndPublish(core, site);
}

/** Two live sites (`a` on a local folder, `b` on SeaweedFS) in a site database. */
export async function twoLiveSites(made) {
  process.env[KEY_ID_ENV] = seaweed.accessKeyId;
  process.env[SECRET_ENV] = seaweed.secretAccessKey;
  const project = await makeProject({ ids: ['a', 'b'], endpoint: seaweed.endpoint });
  const local = pathToFileURL(path.join(project.root, 'storage')).href;
  const raw = JSON.parse(await readFile(project.file, 'utf8'));
  raw.sites[0].storage = { endpoint: local, bucket: 'site-a' };
  made.push(raw.sites[1].storage.bucket);
  await ensureBucket(openStore({ ...seaweed, bucket: raw.sites[1].storage.bucket }), { create: true });
  await writeFile(project.file, JSON.stringify(raw, null, 2));
  await moveSitesIntoStore(project.file, process.env);
  await withCore(project.file, async (core) => {
    for (const site of ['a', 'b']) await makeLive(core, site);
  });
  const homeRoot = pathToFileURL(path.join(project.root, 'home-storage')).href;
  return { project, local, bBucket: raw.sites[1].storage.bucket, homeRoot };
}

/** The site's store settings now, as its runtime resolves them. */
export async function storeOf(file, site) {
  return withCore(file, async (_core, runtime) => {
    const settings = await runtime.siteSettings(site);
    return {
      ...settings.store,
      accessKeyId: settings.store.accessKeyId ?? '',
      secretAccessKey: settings.store.secretAccessKey ?? '',
    };
  });
}

/** Plans and starts a move; answers the accepted operation. */
export async function startMove(core, site, target, extra = {}) {
  const plan = await core.sites.moveStoragePlan({ site, target });
  assert.equal(plan.problem, null, JSON.stringify(plan.problem));
  return core.sites.moveStorage({ site, target, confirm: site, expect: plan.expect, ...extra });
}

/**
 * The site keeps no old copy any more, as the removal of the old copy records it (a later part of the
 * storage move): one kept copy at a time, so a test that moves a site again forgets the first one.
 */
export async function forgetKeptCopy(file, site) {
  const { DatabaseSync } = await import('node:sqlite');
  const settings = await withCore(file, (_core, runtime) => runtime.siteSettings(site));
  const db = new DatabaseSync(settings.dbPath);
  try {
    db.prepare("UPDATE storage_moves SET previous_state = 'removed' WHERE site = ? AND previous_state = 'kept'").run(
      site,
    );
  } finally {
    db.close();
  }
}

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'storage-move-child.mjs');

/** Runs storage-move-child.mjs until it is killed at `phase`; answers the operation it started (or null). */
export function runChildUntilKilled(file, mode, input, phase) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [CHILD, file, mode, JSON.stringify(input), phase], (error, stdout, stderr) => {
      if (error?.signal !== 'SIGKILL') return reject(new Error(`not killed at ${phase}: ${stdout}${stderr}`));
      const first = stdout.split('\n')[0];
      resolve(first ? JSON.parse(first).operation : null);
    });
  });
}

/** The site's state database, opened directly (a test reads or changes its rows). */
export async function withStateDb(file, site, fn) {
  const { DatabaseSync } = await import('node:sqlite');
  const settings = await withCore(file, (_core, runtime) => runtime.siteSettings(site));
  const db = new DatabaseSync(settings.dbPath);
  try {
    return fn(db, settings);
  } finally {
    db.close();
  }
}
