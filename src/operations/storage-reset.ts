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

import { DATABASE_FILE } from '@foliwake/versioned-repository/store/filesystem';

import { forgetStoreArtifacts } from '../publish/code-artifact.js';
import { CONTENT_ONLY } from '../publish/pending-code.js';
import { type SiteReleaseId, type SiteReleaseRecord, refKey, siteReleaseKey } from '../publish/records.js';
import { SITE_BINDING_KEY, STATE_BINDING_FILE, readSiteBinding } from '../sites/binding.js';
import type { CredentialedSite } from '../sites/config.js';
import { ensureBucket, invalidateStoreCapabilities, isLocalStore, openStore } from '../store/index.js';
import type { Store } from '../store/types.js';
import { bucketClient, deleteKey } from './site-creation.js';

/** The steps of a reset, in order. */
export const RESET_STEPS = ['archive-state', 'clear-state', 'clear-storage', 'bind', 'code-prepare', 'sync'] as const;
export type ResetStep = (typeof RESET_STEPS)[number];

/** The site's keys in its bucket: one bucket per site, so all of them. */
export const STORAGE_PREFIX = '';

export type StorageResetErrorCode = 'RESET_STORAGE_FOREIGN' | 'RESET_STORAGE_NOT_EMPTY' | 'RESET_STORAGE_MARKER_INVALID';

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
  /** Objects the `clear-storage` step deleted. */
  objectsDeleted?: number;
  /** What the `code-prepare` step made. */
  codePrepare?: { operation: string | null; state: string; siteRelease: string | null; codeRelease: string | null };
}

const markerFile = (stateDir: string): string => path.join(stateDir, 'reset-storage.json');
/** The lock one reset of a site holds while it runs; recovery takes a reset's row only while it holds it itself. */
export const resetLockOf = (stateDir: string): string => path.join(stateDir, 'reset-storage.lock');

export async function readResetMarker(stateDir: string): Promise<ResetMarker | null> {
  let text: string;
  try {
    text = await readFile(markerFile(stateDir), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const record = JSON.parse(text) as ResetMarker;
  if (record?.schema !== 'site-reset-storage/1' || !Array.isArray(record.done) || typeof record.archive !== 'string' || !/^reset-[0-9TZ]+(-[0-9a-f]+)?$/.test(record.archive)) {
    throw new StorageResetError('RESET_STORAGE_MARKER_INVALID', `${markerFile(stateDir)} is not a site-reset-storage/1 record`);
  }
  return record;
}

/** Written whole (a temporary file and a rename). */
export async function writeResetMarker(stateDir: string, marker: ResetMarker): Promise<void> {
  await mkdir(stateDir, { recursive: true });
  const temp = `${markerFile(stateDir)}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(temp, `${JSON.stringify(marker, null, 2)}\n`);
  await rename(temp, markerFile(stateDir));
}

export const clearResetMarker = (stateDir: string): Promise<void> => rm(markerFile(stateDir), { force: true });

export function newArchiveName(now: Date): string {
  return `reset-${now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${randomBytes(3).toString('hex')}`;
}

// ---------------------------------------------------------------- what a reset loses

export interface StorageCount {
  kind: 'local' | 's3';
  objects: number;
  bytes: number;
  /** The listing stopped at its limit: there are more. */
  truncated: boolean;
}

const MAX_LIST_PAGES = 2000;

/** The site's objects under its prefix (none when the bucket does not exist). */
export async function countStorage(site: CredentialedSite, prefix = STORAGE_PREFIX): Promise<StorageCount> {
  const store = openStore(site.store);
  if (isLocalStore(store)) {
    const file = path.join(store.root, DATABASE_FILE);
    if (!existsSync(file)) return { kind: 'local', objects: 0, bytes: 0, truncated: false };
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(length(bytes)), 0) AS b FROM objects WHERE substr(key, 1, ?) = ?').get(prefix.length, prefix);
      return { kind: 'local', objects: Number(row?.n ?? 0), bytes: Number(row?.b ?? 0), truncated: false };
    } finally {
      db.close();
    }
  }
  let objects = 0;
  let bytes = 0;
  let pages = 0;
  for await (const page of listS3(site, prefix)) {
    objects += page.length;
    bytes += page.reduce((sum, item) => sum + item.size, 0);
    if (++pages >= MAX_LIST_PAGES) return { kind: 's3', objects, bytes, truncated: true };
  }
  return { kind: 's3', objects, bytes, truncated: false };
}

const unescapeXml = (text: string): string => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** ListObjectsV2 of the site's bucket under `prefix`, page by page (a missing bucket: no pages). */
async function* listS3(site: CredentialedSite, prefix: string): AsyncGenerator<Array<{ key: string; size: number }>> {
  const { client, base } = bucketClient(site);
  let continuation: string | null = null;
  for (let page = 0; page < 1_000_000; page += 1) {
    const url = new URL(base);
    url.searchParams.set('list-type', '2');
    if (prefix) url.searchParams.set('prefix', prefix);
    if (continuation) url.searchParams.set('continuation-token', continuation);
    const res = await fetch(await client.sign(url.toString(), { method: 'GET' }));
    const xml = await res.text();
    if (res.status === 404) return;
    if (res.status !== 200) throw new Error(`listing the bucket failed with ${res.status}`);
    const items = [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map((match) => ({
      key: unescapeXml(/<Key>([^<]*)<\/Key>/.exec(match[1] ?? '')?.[1] ?? ''),
      size: Number(/<Size>(\d+)<\/Size>/.exec(match[1] ?? '')?.[1] ?? 0),
    }));
    // Never a key outside the prefix, whatever the service answered.
    yield items.filter((item) => item.key !== '' && item.key.startsWith(prefix));
    continuation = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? unescapeXml(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml)?.[1] ?? '') : null;
    if (!continuation) return;
  }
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
const MOVED = [STATE_BINDING_FILE, 'integration.db', 'integration.db-wal', 'integration.db-shm', 'sources', 'preview-code', 'code-deploy', 'cache'];
/** Tables of the state database that stay: the operations journal and the state lock (held by the reset itself). */
const KEPT_TABLES = new Set(['core_operations', 'core_operation_links', 'state_lock']);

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
    db.exec('ROLLBACK');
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

const DELETE_CONCURRENCY = 8;

/**
 * Deletes the site's objects under `prefix` in its own bucket, `site.json` last; answers how many.
 * Checks afterwards that nothing under the prefix is left (a writer during the reset: refused).
 */
export async function sweepStorage(site: CredentialedSite, prefix = STORAGE_PREFIX): Promise<number> {
  const store = openStore(site.store);
  let deleted = 0;
  if (isLocalStore(store)) {
    const file = path.join(store.root, DATABASE_FILE);
    if (!existsSync(file)) return 0;
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      deleted += Number(db.prepare('DELETE FROM objects WHERE substr(key, 1, ?) = ? AND key <> ?').run(prefix.length, prefix, SITE_BINDING_KEY).changes);
      if (SITE_BINDING_KEY.startsWith(prefix)) deleted += Number(db.prepare('DELETE FROM objects WHERE key = ?').run(SITE_BINDING_KEY).changes);
    } finally {
      db.close();
    }
  } else {
    let binding = false;
    for await (const page of listS3(site, prefix)) {
      const keys = page.map((item) => item.key).filter((key) => {
        if (key !== SITE_BINDING_KEY) return true;
        binding = true;
        return false;
      });
      for (let i = 0; i < keys.length; i += DELETE_CONCURRENCY) {
        await Promise.all(keys.slice(i, i + DELETE_CONCURRENCY).map((key) => deleteKey(site, key)));
      }
      deleted += keys.length;
    }
    if (binding) {
      await deleteKey(site, SITE_BINDING_KEY);
      deleted += 1;
    }
  }
  // Nothing this process verified or probed against the bucket holds any more.
  invalidateStoreCapabilities(store);
  forgetStoreArtifacts(store);
  const left = await countStorage(site, prefix);
  if (left.objects > 0) throw new StorageResetError('RESET_STORAGE_NOT_EMPTY', `${left.objects} object(s) appeared in bucket ${site.store.bucket} during the reset`);
  return deleted;
}
