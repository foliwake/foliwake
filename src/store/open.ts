// The one way the engine opens a site's store from its configuration: an S3-compatible
// bucket, or a folder of the filesystem store when the endpoint is `file:///…`
// (src/sites/storage-config.ts). Every caller that used createS3Store(site.store) uses this.
//
// The filesystem store (one SQLite database per folder) is opened once per folder and process
// and stays open for the process lifetime: callers open stores per operation and never close
// them, which is free for S3 but would leak database connections here.
//
// A "bucket" of a local endpoint is the folder `<endpoint path>/<bucket>`. As with S3, only
// ensureBucket({create: true}) makes it; a missing folder is StoreError('missing_bucket').
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';

import { cancelQuietly, readBounded, type StreamPutOptions } from '@foliwake/versioned-repository/store';
import {
  DATABASE_FILE,
  createFilesystemStore,
  type FilesystemStore,
  openFilesystemStoreReadOnly,
  type ReadOnlyFilesystemStore,
} from '@foliwake/versioned-repository/store/filesystem';

import { fileBucketRoot, isFileEndpoint } from '../sites/storage-config.js';
import { type CapabilityReport, checkStoreCapabilities as probeStore, probeKeys as probeKeysOf } from './capabilities.js';
import { count } from '@foliwake/versioned-repository/instrumentation';
import { type EnsureOptions, type EnsuredCapabilities, ensureStoreCapabilities as ensureProbed, invalidateStoreCapabilities, setStoreIdentity } from './capability-cache.js';
import { StoreError } from './errors.js';
import { createS3Store, deleteProbeObject as deleteS3Probe, ensureBucket as ensureS3Bucket, type S3StoreOptions } from './s3.js';
import type { Store } from './types.js';

/** A store over a local folder: `root` is the bucket folder. */
export interface LocalBucketStore extends Store {
  readonly kind: 'local';
  readonly root: string;
}

const LOCAL = Symbol('store.local-bucket');
const opened = new Map<string, FilesystemStore>();

function backing(root: string, { create = false }: { create?: boolean } = {}): FilesystemStore {
  const known = opened.get(root);
  if (known) return known;
  if (!create && !existsSync(root)) throw new StoreError('missing_bucket', `The storage folder ${root} does not exist. Creating the site creates it; nothing was created.`, { status: 404 });
  const store = createFilesystemStore({ root });
  opened.set(root, store);
  return store;
}

// A missing folder is a rejected promise, and the body nobody will read is cancelled.
async function putStreamIn(root: string, key: string, body: ReadableStream<Uint8Array>, options: StreamPutOptions) {
  let store: FilesystemStore;
  try {
    store = backing(root);
  } catch (error) {
    await cancelQuietly(body, error);
    throw error;
  }
  return store.putStreamCreateOnly(key, body, options);
}

/** Marks a store as the folder it is over. */
function asLocalBucket(store: LocalBucketStore): LocalBucketStore {
  Object.defineProperty(store, LOCAL, { enumerable: false, value: true });
  setStoreIdentity(store, `local:${store.root}`);
  return store;
}

function localBucket(root: string): LocalBucketStore {
  return asLocalBucket({
    kind: 'local',
    root,
    // async: a missing folder is a rejected promise, as an S3 store's failures are.
    get: async (key, options) => backing(root).get(key, options),
    head: async (key) => backing(root).head(key),
    getStream: async (key, options) => backing(root).getStream(key, options),
    heldByStream: async (key) => backing(root).heldByStream(key),
    readBounded: async (key, maxBytes, options) => readBounded(backing(root), key, maxBytes, options),
    putCreateOnly: async (key, bytes, contentType, options) =>
      backing(root).putCreateOnly(key, bytes, contentType, options),
    putStreamCreateOnly: async (key, body, options) => putStreamIn(root, key, body, options),
    putIfMatch: async (key, bytes, token, contentType, options) =>
      backing(root).putIfMatch(key, bytes, token, contentType, options),
  });
}

/** Folders opened to be read only (openStoreToRead), kept open as the others are. */
const readers = new Map<string, ReadOnlyFilesystemStore>();
const READER_BUSY_MS = 5000;

/** The folder for a read that must change nothing: null when it holds no store yet, and none is made. */
function reader(root: string): FilesystemStore | ReadOnlyFilesystemStore | null {
  const known = opened.get(root) ?? readers.get(root);
  if (known) return known;
  if (!existsSync(root)) {
    throw new StoreError('missing_bucket', `The storage folder ${root} does not exist.`, { status: 404 });
  }
  if (!existsSync(path.join(root, DATABASE_FILE))) return null;
  const options = { root, databaseFile: DATABASE_FILE, busyTimeoutMs: READER_BUSY_MS };
  const store = openFilesystemStoreReadOnly(options);
  readers.set(root, store);
  return store;
}

const refuseWrite = async (): Promise<never> => {
  throw new TypeError('This store was opened to be read only.');
};

const MISSING = { status: 'missing' } as const;

/** The same folder for reads alone. One without a store answers as an empty bucket does. */
function readableBucket(root: string): LocalBucketStore {
  return asLocalBucket({
    kind: 'local',
    root,
    get: async (key, options) => reader(root)?.get(key, options) ?? MISSING,
    head: async (key) => reader(root)?.head!(key) ?? MISSING,
    getStream: async (key, options) => reader(root)?.getStream!(key, options) ?? MISSING,
    heldByStream: async (key) => reader(root)?.heldByStream!(key) ?? 0,
    readBounded: async (key, maxBytes, options) => {
      const store = reader(root);
      return store === null ? MISSING : readBounded(store, key, maxBytes, options);
    },
    putCreateOnly: refuseWrite,
    putStreamCreateOnly: refuseWrite,
    putIfMatch: refuseWrite,
  });
}

/** Whether a store is a local folder (no HEAD bucket, no probe deletion, no request signing). */
export function isLocalStore(store: Store | null | undefined): store is LocalBucketStore {
  return Boolean(store && Reflect.get(store, LOCAL) === true);
}

/** The site's store as its configuration names it. */
export function openStore(config: S3StoreOptions): Store {
  return isFileEndpoint(config.endpoint) ? localBucket(fileBucketRoot(config.endpoint, config.bucket)) : createS3Store(config);
}

/**
 * The same store for work that only reads it. A local folder is opened read-only, and one that holds no store yet stays
 * as it is: opening it to write would make a database in it.
 */
export function openStoreToRead(config: S3StoreOptions): Store {
  return isFileEndpoint(config.endpoint)
    ? readableBucket(fileBucketRoot(config.endpoint, config.bucket))
    : createS3Store(config);
}

/**
 * Creates the bucket (or the local folder, 0700) if it does not exist; with `create: false` a
 * missing one is StoreError('missing_bucket'). S3 stores: unchanged (src/store/s3.ts).
 */
export async function ensureBucket(store: Store, { create = true }: { create?: boolean } = {}): Promise<{ bucket: string | null; created: boolean }> {
  if (!isLocalStore(store)) return ensureS3Bucket(store, { create });
  const bucket = path.basename(store.root);
  if (existsSync(store.root)) return { bucket, created: false };
  if (!create) throw new StoreError('missing_bucket', `The storage folder ${store.root} does not exist. Creating the site creates it; nothing was created.`, { status: 404 });
  mkdirSync(path.dirname(store.root), { recursive: true, mode: 0o700 });
  backing(store.root, { create: true }); // createFilesystemStore makes the folder (0700) and its database
  return { bucket, created: true };
}

// Capability probes: the filesystem store's conditional writes are the engine's own (its C1–C5
// conformance suite), and it has no delete, so its probe writes nothing and reports them supported.
const LOCAL_CAPABILITIES = (prefix: string): CapabilityReport => ({ ok: true, failures: [], prefix });

/** checkStoreCapabilities of the storage package; a local folder is not probed. */
export async function checkStoreCapabilities(store: Store, options: { concurrency?: number; prefix?: string } = {}): Promise<CapabilityReport> {
  return isLocalStore(store) ? LOCAL_CAPABILITIES(options.prefix ?? `_probe/${randomBytes(8).toString('hex')}/`) : probeStore(store, options);
}

/**
 * ensureStoreCapabilities of the storage package; a local folder is not probed. A real probe of an
 * S3 store is followed by the deletion of exactly its own objects (cleanupProbeObjects), which is
 * best effort and never part of the probe's `ok`.
 */
export function ensureStoreCapabilities(store: Store, options: EnsureOptions = {}): Promise<EnsuredCapabilities> {
  if (isLocalStore(store)) return ensureProbed(store, { ...options, probe: async () => LOCAL_CAPABILITIES(`_probe/${randomBytes(8).toString('hex')}/`) });
  return ensureProbed(store, { probe: probeAndClean, ...options });
}

async function probeAndClean(store: Store): Promise<CapabilityReport> {
  const report = await probeStore(store);
  const cleanup = await cleanupProbeObjects(store, report.prefix);
  count('store.probe.cleanup.deleted', cleanup.deleted.length);
  count('store.probe.cleanup.leftovers', cleanup.leftovers.length);
  return report;
}

/** What became of a probe's objects: keys whose deletion the store accepted, and keys left (with why). */
export interface ProbeCleanup {
  deleted: string[];
  leftovers: Array<{ key: string; reason: string }>;
}

/**
 * Deletes exactly the objects a probe at `prefix` may have written (probeKeys(prefix).all, also a
 * failed probe's `absent.json`), in parallel, once every request of that probe has settled (the
 * caller awaits the probe first). Best effort: a store that refuses DELETE (credentials scoped
 * without it), a timeout or a non-S3 store leaves the keys and reports them; nothing is thrown.
 * Never sweeps `_probe/`: other processes may be probing. A store under a key prefix
 * (createPrefixedStore) has no deletion: the `_probe/` guard of the S3 adapter is not relaxed for it.
 */
export async function cleanupProbeObjects(store: Store, prefix: string): Promise<ProbeCleanup> {
  const out: ProbeCleanup = { deleted: [], leftovers: [] };
  if (isLocalStore(store)) return out; // the local probe writes nothing
  const keys = probeKeysOf(prefix).all;
  const results = await Promise.allSettled(keys.map((key) => deleteS3Probe(store, key)));
  for (const [i, result] of results.entries()) {
    const key = keys[i] as string;
    if (result.status === 'fulfilled') out.deleted.push(key);
    else out.leftovers.push({ key, reason: result.reason instanceof Error ? result.reason.message : String(result.reason) });
  }
  return out;
}

/** deleteProbeObject of the S3 adapter; a local folder holds no probe objects (nothing to delete). */
export async function deleteProbeObject(store: Store, key: string): Promise<void> {
  if (!isLocalStore(store)) await deleteS3Probe(store, key);
}

/** Removes a local bucket this process created (sites.create's rollback): closes its database, then deletes the folder. */
export async function removeLocalBucket(store: LocalBucketStore): Promise<void> {
  for (const stores of [opened, readers]) {
    stores.get(store.root)?.close();
    stores.delete(store.root);
  }
  invalidateStoreCapabilities(store);
  rmSync(store.root, { recursive: true, force: true });
}

/** Closes the local stores this process opened (tests; a server at exit). */
export function closeLocalStores(): void {
  for (const stores of [opened, readers]) {
    for (const store of stores.values()) store.close();
    stores.clear();
  }
}
