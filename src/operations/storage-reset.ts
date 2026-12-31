// The engine side of the owner's storage reset (`sites.resetStorage`): what a reset would lose, the archive
// of the site's state, the state database emptied, and the site's objects deleted from its own bucket.
// Core calls these in order and keeps its progress in `<stateDir>/reset-storage.json`, so a reset that stopped
// goes on from its step.
//
// The bucket is the site's: one bucket per site, bound to it by
// `site.json`. A reset deletes only keys under the site's storage prefix in that bucket — today the
// whole bucket, `STORAGE_PREFIX` — and only after `site.json` names this very site and storage target.
// `site.json` is deleted last, so a sweep that stopped halfway still shows whose bucket it is.
//
// The state is never deleted: the publisher database is copied whole (`VACUUM INTO`) into
// `<stateDir>/archive/reset-<time>/`, the other state of the old storage (bindings, source snapshots,
// the integration database, preview code, deploy records, caches) is moved there. Pushed content
// (`pushed/`), the creation record and the lock files stay.
//
// Errors name paths and the bucket: core maps them to fixed texts (src/core/errors.ts).
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';

import { rollBack } from '../shared/sqlite-transaction.js';
import { FOUNDINGS_TABLE, hasFounding } from '../catalog/index.js';
import { holdsCatalogKey } from '../catalog/journal/presence.js';
import { forgetStoreArtifacts } from '../publish/code-artifact.js';
import { CONTENT_ONLY } from '../publish/pending-code.js';
import { type SiteReleaseId, type SiteReleaseRecord, refKey, siteReleaseKey } from '../publish/records.js';
import { SITE_BINDING_KEY, STATE_BINDING_FILE, readSiteBinding } from '../sites/binding.js';
import { resetMarkerPath } from '../sites/unfinished-reset.js';
import { LOOKS_TABLE } from './detail-removal/looks.js';
import { NEW_SITE_FILE } from './detail-removal/new-site-mark.js';
import { CLEANING_TABLES } from './detail-removal/records.js';
import type { CredentialedSite } from '../sites/config.js';
import { type StorageCount, bucketAdmin } from '../store/bucket-admin.js';
import { ensureBucket, invalidateStoreCapabilities, openStore } from '../store/index.js';
import type { Store } from '../store/types.js';
import { beginDrain, untilDrained } from './storage-move/drain.js';

export type { StorageCount };

/** The steps of a reset, in order. */
export const RESET_STEPS = ['archive-state', 'clear-state', 'clear-storage', 'bind', 'code-prepare', 'sync'] as const;
export type ResetStep = (typeof RESET_STEPS)[number];

/** The site's keys in its bucket: one bucket per site, so all of them. */
export const STORAGE_PREFIX = '';

export type StorageResetErrorCode =
  'RESET_STORAGE_CATALOG' | 'RESET_STORAGE_FOREIGN' | 'RESET_STORAGE_NOT_EMPTY' | 'RESET_STORAGE_MARKER_INVALID';

export class StorageResetError extends Error {
  declare readonly code: StorageResetErrorCode;

  /** `detail` may name paths and the bucket: it goes to the server's log, never into an answer. */
  constructor(code: StorageResetErrorCode, detail: string) {
    super(detail);
    this.name = 'StorageResetError';
    this.code = code;
  }
}

// ---------------------------------------------------------------- progress record

/** `<stateDir>/reset-storage.json`: a reset that has started and not finished. */
export interface ResetMarker {
  schema: 'site-reset-storage/1';
  site: string;
  storageTarget: string;
  startedAt: string;
  /** The archive folder's name under `<stateDir>/archive/`. */
  archive: string;
  /** The commit to prepare again (null: the checkout's HEAD). */
  rev: string | null;
  done: ResetStep[];
  /**
   * Until when (wall time) deletes of a run that stopped in `clear-storage` may still land: recorded by the run that
   * goes on from it, taken away before that run deletes anything itself.
   */
  drainUntil?: number;
  /** Objects the `clear-storage` step deleted. */
  objectsDeleted?: number;
  /** What the `code-prepare` step made. */
  codePrepare?: { operation: string | null; state: string; siteRelease: string | null; codeRelease: string | null };
}

/** The lock one reset of a site holds while it runs; recovery takes a reset's row only while it holds it itself. */
export const resetLockOf = (stateDir: string): string => path.join(stateDir, 'reset-storage.lock');

export async function readResetMarker(stateDir: string): Promise<ResetMarker | null> {
  let text: string;
  try {
    text = await readFile(resetMarkerPath(stateDir), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const record = JSON.parse(text) as ResetMarker;
  if (record?.schema !== 'site-reset-storage/1' || !Array.isArray(record.done) || typeof record.archive !== 'string' || !/^reset-[0-9TZ]+(-[0-9a-f]+)?$/.test(record.archive)) {
    throw new StorageResetError('RESET_STORAGE_MARKER_INVALID', `${resetMarkerPath(stateDir)} is not a site-reset-storage/1 record`);
  }
  return record;
}

/** Whether a reset stopped after it archived the site's state binding and before it bound the site again. */
export async function isResetUnbound(stateDir: string): Promise<boolean> {
  const marker = await readResetMarker(stateDir);
  return marker !== null && !marker.done.includes('bind');
}

/** Written whole (a temporary file and a rename). */
export async function writeResetMarker(stateDir: string, marker: ResetMarker): Promise<void> {
  await mkdir(stateDir, { recursive: true });
  const temp = `${resetMarkerPath(stateDir)}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(temp, `${JSON.stringify(marker, null, 2)}\n`);
  await rename(temp, resetMarkerPath(stateDir));
}

export const clearResetMarker = (stateDir: string): Promise<void> => rm(resetMarkerPath(stateDir), { force: true });

export function newArchiveName(now: Date): string {
  return `reset-${now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${randomBytes(3).toString('hex')}`;
}

// ---------------------------------------------------------------- what a reset loses

/** The site's objects under its prefix (none when the bucket does not exist). */
export function countStorage(site: CredentialedSite, prefix = STORAGE_PREFIX): Promise<StorageCount> {
  return bucketAdmin(site.store).count(prefix);
}

export interface ChannelHead {
  siteRelease: string;
  generation: number | null;
  codeRelease: string | null;
  /** The commit live code came from, as recorded (`git:<sha>`), or null. */
  sourceRevision: string | null;
}

/** Live and preview as the bucket says (refs and release records); null where there is none. */
export async function readHeads(site: CredentialedSite): Promise<{ live: ChannelHead | null; preview: ChannelHead | null }> {
  const store = openStore(site.store);
  try {
    await ensureBucket(store, { create: false });
  } catch (error) {
    if ((error as { kind?: string }).kind === 'missing_bucket') return { live: null, preview: null };
    throw error;
  }
  return { live: await headOf(store, 'live'), preview: await headOf(store, 'preview') };
}

async function readJson(store: Store, key: string): Promise<unknown> {
  const got = await store.get(key);
  if (got.status !== 'ok') return null;
  try {
    return JSON.parse(got.body.toString('utf8'));
  } catch {
    return null;
  }
}

async function headOf(store: Store, channel: 'live' | 'preview'): Promise<ChannelHead | null> {
  const ref = (await readJson(store, refKey(channel))) as { site_release?: unknown; generation?: unknown } | null;
  if (typeof ref?.site_release !== 'string') return null;
  const record = (await readJson(store, siteReleaseKey(ref.site_release as SiteReleaseId))) as SiteReleaseRecord | null;
  // Content publications keep the code of the release before them and carry no commit: go back to the one that made the code live.
  let codeFrom = record;
  for (let guard = 0; codeFrom && !codeFrom.source_revision && CONTENT_ONLY.has(codeFrom.operation?.kind) && codeFrom.parent && guard < 10_000; guard += 1) {
    codeFrom = (await readJson(store, siteReleaseKey(codeFrom.parent))) as SiteReleaseRecord | null;
  }
  const sameCode = codeFrom !== null && record !== null && codeFrom.code_release === record.code_release;
  return { siteRelease: ref.site_release, generation: typeof ref.generation === 'number' ? ref.generation : null, codeRelease: record?.code_release ?? null, sourceRevision: sameCode ? (codeFrom?.source_revision ?? null) : null };
}

/** The commit of a recorded source revision (`git:<sha>`), or null (unknown, dirty, a working folder). */
export function commitOf(sourceRevision: string | null): string | null {
  const match = sourceRevision === null ? null : /^git:([0-9a-f]{40})$/.exec(sourceRevision);
  return match ? (match[1] ?? null) : null;
}

export interface StateHistory {
  /** Publisher operations (preview, publish, code …) of the state database. */
  publisherOperations: number;
  /** Of them, those that committed a release. */
  committedReleases: number;
  branchOperations: number;
  /** Rows of the page journal (page ledger). */
  pageJournal: number;
  /** Core operations not finished yet (a reset waits for them). */
  unfinishedOperations: number;
}

const COMMITTED = ['committed', 'invalidation_pending', 'done'];

/** What the state database holds, read from a private copy (null: no database). */
export async function readStateHistory(dbPath: string): Promise<StateHistory | null> {
  if (!existsSync(dbPath)) return null;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'site-reset-db-'));
  try {
    const copy = path.join(dir, 'publisher.sqlite');
    await copyFile(dbPath, copy);
    if (existsSync(`${dbPath}-wal`)) await copyFile(`${dbPath}-wal`, `${copy}-wal`);
    const db = new DatabaseSync(copy);
    try {
      const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
      const count = (table: string, where = '', ...args: string[]): number => (tables.has(table) ? Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table} ${where}`).get(...args)?.n ?? 0) : 0);
      return {
        publisherOperations: count('operations'),
        committedReleases: count('operations', `WHERE state IN (${COMMITTED.map(() => '?').join(', ')})`, ...COMMITTED),
        branchOperations: count('branch_operations'),
        pageJournal: count('page_ledger'),
        unfinishedOperations: count('core_operations', "WHERE state IN ('queued', 'running')"),
      };
    } finally {
      db.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- the steps

/** State of the old storage that moves into the archive (when present). */
const MOVED = [
  STATE_BINDING_FILE,
  NEW_SITE_FILE,
  'integration.db',
  'integration.db-wal',
  'integration.db-shm',
  'sources',
  'preview-code',
  'code-deploy',
  'cache',
];
/**
 * Tables of the state database that stay: the operations journal, the state lock (held by the reset itself)
 * the storage moves (a reset keeps the record of an old copy the site left behind) and the record of storages
 * a catalog was begun in (the site may move back to one), what was approved for old operations, and what was removed.
 */
const KEPT_TABLES = new Set([
  'core_operations',
  'core_operation_links',
  'state_lock',
  'storage_moves',
  FOUNDINGS_TABLE,
  ...CLEANING_TABLES,
  LOOKS_TABLE,
]);

export const archiveDir = (stateDir: string, name: string): string => path.join(stateDir, 'archive', name);

/**
 * Archives the state: a consistent copy of the state database (`db`, the reset's own connection,
 * under the state lock) and the old storage's other state moved. Done again after a stop, it keeps
 * what is archived already and moves what is still there.
 */
export async function archiveState(stateDir: string, name: string, db: DatabaseSync): Promise<void> {
  const target = archiveDir(stateDir, name);
  await mkdir(target, { recursive: true, mode: 0o700 });
  const copy = path.join(target, 'publisher.sqlite');
  if (!existsSync(copy)) {
    const partial = `${copy}.partial`;
    await rm(partial, { force: true });
    db.prepare('VACUUM INTO ?').run(partial);
    await rename(partial, copy);
  }
  for (const entry of MOVED) {
    const from = path.join(stateDir, entry);
    if (!existsSync(from)) continue;
    const to = path.join(target, entry);
    // A stop between two renames leaves the first in the archive: never overwrite what is there.
    await rename(from, existsSync(to) ? `${to}.${randomBytes(3).toString('hex')}` : to);
  }
}

/**
 * Empties the state database in place: every table except the operations journal and the state lock
 * goes (the engine creates them again, empty). Old operations whose cache refresh was still pending
 * stay in the journal; core settles them.
 */
export function clearStateTables(db: DatabaseSync): string[] {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((row) => String(row.name));
  const dropped = tables.filter((table) => !KEPT_TABLES.has(table));
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const view of db.prepare("SELECT name FROM sqlite_master WHERE type IN ('view', 'trigger')").all()) db.exec(`DROP ${view.type === 'view' ? 'VIEW' : 'TRIGGER'} IF EXISTS "${String(view.name).replace(/"/g, '""')}"`);
    for (const table of dropped) db.exec(`DROP TABLE IF EXISTS "${table.replace(/"/g, '""')}"`);
    db.exec('COMMIT');
  } catch (error) {
    rollBack(db);
    throw error;
  }
  return dropped;
}

/**
 * The bucket may be emptied by this reset: its `site.json` names this site and storage target, or it
 * has none and either no published site or one this very reset was already emptying.
 */
export async function checkStorageOwner(site: CredentialedSite, { resuming }: { resuming: boolean }): Promise<void> {
  const store = openStore(site.store);
  try {
    await ensureBucket(store, { create: false });
  } catch (error) {
    if ((error as { kind?: string }).kind === 'missing_bucket') return;
    throw error;
  }
  const binding = await readSiteBinding(store).catch(() => {
    throw new StorageResetError('RESET_STORAGE_FOREIGN', `${SITE_BINDING_KEY} of bucket ${site.store.bucket} is not a site binding`);
  });
  if (binding && (binding.site !== site.id || binding.storage_target !== site.storageTarget)) {
    throw new StorageResetError('RESET_STORAGE_FOREIGN', `bucket ${site.store.bucket} is bound to site ${binding.site} (${binding.storage_target}), not to ${site.id} (${site.storageTarget})`);
  }
  if (!binding && !resuming && (await store.get(refKey('live'))).status === 'ok') {
    throw new StorageResetError('RESET_STORAGE_FOREIGN', `bucket ${site.store.bucket} holds a published site without ${SITE_BINDING_KEY}`);
  }
}

/** Whether the state database records that a catalog was begun in the site's storage. */
function foundingRecorded({ dbPath, storageTarget }: CredentialedSite): boolean {
  if (!existsSync(dbPath)) return false;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return hasFounding(db, storageTarget);
  } finally {
    db.close();
  }
}

/**
 * Refuses the reset of a storage that holds a media catalog or may still get one (docs/contracts/media-catalog.md
 * §2.4): a reset uses the same keys again, and a write of the old catalog that its writer gave up waiting for could
 * land among them afterwards. Final only under the site's state lease, which every catalog write holds.
 */
export async function refuseCatalogReset(site: CredentialedSite): Promise<void> {
  if (!foundingRecorded(site) && !(await holdsCatalogKey(bucketAdmin(site.store)))) return;
  throw new StorageResetError('RESET_STORAGE_CATALOG', `${site.storageTarget} holds a media catalog, or one was begun`);
}

/**
 * Before a run that goes on from a stopped one: waits until deletes of the stopped one can no longer land
 * (storage-move/drain.ts, with its assumption about the service). They would otherwise remove objects that are stored
 * again after the reset, under the same keys. The stopped run may have deleted once the state was cleared and until the
 * storage was; no process of it lives, since this run holds the reset's lock.
 */
export async function awaitEarlierDeletes(stateDir: string, marker: ResetMarker): Promise<void> {
  if (!marker.done.includes('clear-state') || marker.done.includes('clear-storage')) return;
  const id = `reset:${marker.archive}`;
  if (marker.drainUntil === undefined) {
    marker.drainUntil = beginDrain(id);
    await writeResetMarker(stateDir, marker);
  }
  await untilDrained(id, () => marker.drainUntil);
}

/** Before this run deletes: a run after it finds no drain, so it records one of its own. */
export async function noteDeleting(stateDir: string, marker: ResetMarker): Promise<void> {
  if (marker.drainUntil === undefined) return;
  delete marker.drainUntil;
  await writeResetMarker(stateDir, marker);
}

/**
 * Deletes the site's objects under `prefix` in its own bucket, `site.json` last; answers how many.
 * Checks afterwards that nothing under the prefix is left (a writer during the reset: refused).
 */
export async function sweepStorage(site: CredentialedSite, prefix = STORAGE_PREFIX): Promise<number> {
  const admin = bucketAdmin(site.store);
  let deleted = 0;
  let binding = false;
  for await (const page of admin.list({ prefix })) {
    const keys = page.map((item) => item.key).filter((key) => key !== SITE_BINDING_KEY);
    if (keys.length < page.length) binding = true;
    await admin.remove(keys);
    deleted += keys.length;
  }
  if (binding) {
    await admin.remove([SITE_BINDING_KEY]);
    deleted += 1;
  }
  const store = openStore(site.store);
  // Nothing this process verified or probed against the bucket holds any more.
  invalidateStoreCapabilities(store);
  forgetStoreArtifacts(store);
  const left = await countStorage(site, prefix);
  if (left.objects > 0) throw new StorageResetError('RESET_STORAGE_NOT_EMPTY', `${left.objects} object(s) appeared in bucket ${site.store.bucket} during the reset`);
  return deleted;
}
