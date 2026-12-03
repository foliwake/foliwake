// Site bindings.
//
// A site's bucket and its publisher state directory are each bound to the
// site identity and storage target by a minimal record:
//
//   store  site.json                    { schema: 'site-binding/1', site, storage_target, created_at, adopted }
//   state  <stateDir>/site-binding.json { schema: 'site-state-binding/1', site, storage_target, created_at, adopted }
//
// Both are written create-only and never rewritten. refs/live.json and every
// other key are unchanged: the bucket identifies the site.
//
// checkBinding() decides, from what exists, whether an intent may proceed:
//   init  — empty bucket (no site.json, no refs/live.json) and state without
//           history → both bindings are created, then init runs.
//   use   — every other mutation: both bindings exist and name this site and
//           storage target.
//   adopt — validated here; the writes happen in adoptSite().
// A refusal throws SiteBindingError and writes nothing.
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';

import { propertyOf } from '../publish/records.js';
import { canonicalBytes } from '../shared/canonical.js';
import { phase } from '../observability/timings.js';
import type { Store } from '../store/types.js';
import {
  type BindingIntent,
  type BindingSite,
  type SiteBindingErrorCode,
  type StateBindingRecord,
  type StoreBindingRecord,
  SITE_BINDING_KEY,
  SiteBindingError,
  bucketHasLive,
  parse,
  readSiteBinding,
  readStateBinding,
  stateBindingPath,
  stateBindingRecord,
  storeBindingRecord,
} from './binding-records.js';

export {
  type BindingIntent,
  type BindingSite,
  type SiteBindingErrorCode,
  type StateBindingRecord,
  type StoreBindingRecord,
  SITE_BINDING_KEY,
  SITE_BINDING_SCHEMA,
  STATE_BINDING_FILE,
  STATE_BINDING_SCHEMA,
  SiteBindingError,
  readSiteBinding,
  readStateBinding,
  stateBindingPath,
  stateBindingRecord,
  storeBindingRecord,
} from './binding-records.js';
export { type AdoptResult, adoptSite } from './binding-adopt.js';

const COMMITTED: ReadonlySet<SQLOutputValue> = new Set(['committed', 'invalidation_pending', 'done']);

/** A publisher operation of a state database as inspectDatabase() reads it (values as SQLite returns them). */
export interface DatabaseOperation {
  operation_id: SQLOutputValue;
  kind: SQLOutputValue;
  state: SQLOutputValue;
  /** Parsed intent JSON; `{}` when it is not JSON. */
  intent: unknown;
}

/** A branch-manager operation of a state database. */
export interface DatabaseBranchOperation {
  operation_id: SQLOutputValue;
  kind: SQLOutputValue;
  branch: SQLOutputValue;
  label: SQLOutputValue;
  state: SQLOutputValue;
  intent: unknown;
}

/** What a (possibly foreign) publisher database holds. */
export interface DatabaseReport {
  operations: DatabaseOperation[];
  committed: DatabaseOperation[];
  open: DatabaseOperation[];
  /** COUNT(*) of pending invalidations (0 without the table). */
  pendingInvalidations: unknown;
  branchOperations: DatabaseBranchOperation[];
  openBranchOperations: number;
  provenance: Array<{ code_release: SQLOutputValue; source_revision: SQLOutputValue }>;
}

// Read-only look at a publisher database: never creates or migrates it.
// Returns null when the file does not exist.
// SQLite creates -wal/-shm files even for a read-only open of a WAL
// database, so the files are copied to a private temp directory first.
export async function inspectDatabase(dbPath: string): Promise<DatabaseReport | null> {
  if (!existsSync(dbPath)) return null;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'site-binding-db-'));
  try {
    const copy = path.join(dir, 'publisher.sqlite');
    await copyFile(dbPath, copy);
    if (existsSync(`${dbPath}-wal`)) await copyFile(`${dbPath}-wal`, `${copy}-wal`);
    return readDatabase(copy);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const OPEN_BRANCH_STATES: readonly SQLOutputValue[] = ['requested', 'commit_pending', 'commit_unknown'];
const OPEN_STATES: readonly SQLOutputValue[] = ['requested', 'prepared', 'rebasing', 'commit_pending', 'commit_unknown'];

function readDatabase(file: string): DatabaseReport {
  const db = new DatabaseSync(file);
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    const operations = tables.has('operations') ? db.prepare('SELECT operation_id, kind, state, intent FROM operations ORDER BY created_at, rowid').all() : [];
    const pendingInvalidations = tables.has('invalidations') ? propertyOf(db.prepare("SELECT COUNT(*) AS n FROM invalidations WHERE state = 'pending'").get(), 'n') : 0;
    const branchOperations: DatabaseBranchOperation[] = tables.has('branch_operations')
      ? db
          .prepare('SELECT operation_id, kind, branch, label, state, intent FROM branch_operations ORDER BY created_at, rowid')
          .all()
          .map((row) => ({ operation_id: row.operation_id, kind: row.kind, branch: row.branch, label: row.label, state: row.state, intent: parse(row.intent) ?? {} }))
      : [];
    const openBranchOperations = branchOperations.filter((row) => OPEN_BRANCH_STATES.includes(row.state)).length;
    const provenance = tables.has('code_provenance')
      ? db.prepare('SELECT code_release, source_revision FROM code_provenance').all().map((row) => ({ code_release: row.code_release, source_revision: row.source_revision }))
      : [];
    const parsed: DatabaseOperation[] = operations.map((row) => ({ operation_id: row.operation_id, kind: row.kind, state: row.state, intent: parse(row.intent) ?? {} }));
    const committed = parsed.filter((row) => COMMITTED.has(row.state));
    const open = parsed.filter((row) => OPEN_STATES.includes(row.state));
    return { operations: parsed, committed, open, pendingInvalidations, branchOperations, openBranchOperations, provenance };
  } finally {
    db.close();
  }
}

const describe = (record: { site: string; storage_target: string }): string => `site "${record.site}" (${record.storage_target})`;

function checkStoreRecord(record: StoreBindingRecord, site: BindingSite): void {
  if (record.site !== site.id || record.storage_target !== site.storageTarget) {
    throw new SiteBindingError(
      'SITE_BINDING_CONFLICT',
      `Bucket ${site.store.bucket} is bound to ${describe(record)}, not to site "${site.id}" (${site.storageTarget}). ` +
        'Check "storage" for this site in the project configuration; every site needs its own bucket. Nothing was changed.',
      { store: record },
    );
  }
}

function checkStateRecord(record: StateBindingRecord, site: BindingSite): void {
  if (record.site !== site.id || record.storage_target !== site.storageTarget) {
    throw new SiteBindingError(
      'SITE_STATE_CONFLICT',
      `State directory ${site.stateDir} belongs to ${describe(record)}, not to site "${site.id}" (${site.storageTarget}). ` +
        'Every site needs its own stateDir; never reuse another site\'s database. Fix "stateDir" or "storage" in the project configuration. Nothing was changed.',
      { state: record },
    );
  }
}

// Throws SITE_STATE_CONFLICT when an unbound state directory already holds
// publisher history (it belongs to some other installation).
function refuseUnboundHistory(site: BindingSite, database: DatabaseReport | null, action: string): void {
  const count = database ? database.operations.length + database.branchOperations.length : 0;
  if (count > 0) {
    throw new SiteBindingError(
      'SITE_STATE_CONFLICT',
      `State directory ${site.stateDir} has no site binding but its database holds ${count} operation(s) from an earlier installation. ` +
        `${action} Nothing was changed.`,
    );
  }
}

/** inspectBinding()/checkBinding() result: `create` says which bindings an `init` must write. */
export interface BindingReport {
  intent: BindingIntent;
  store: StoreBindingRecord | null;
  state: StateBindingRecord | null;
  database: DatabaseReport | null;
  live: boolean;
  create: { store: boolean; state: boolean };
}

/** Bucket and site for a binding check (`intent` is validated at run time). */
export interface BindingCheck {
  store: Pick<Store, 'get'>;
  site: BindingSite;
  intent: BindingIntent;
}

/**
 * Checks the bindings for `intent` without writing anything.
 * Returns { intent, store, state, database, live, create: { store, state } }:
 * `create` says which bindings an `init` must write.
 */
export async function inspectBinding({ store, site, intent }: BindingCheck): Promise<BindingReport> {
  if (!['init', 'use', 'adopt'].includes(intent)) throw new TypeError(`checkBinding: unknown intent ${JSON.stringify(intent)}`);
  // W2: the three reads are independent point-in-time reads (nothing here writes); they run
  // concurrently and all settle before anything is decided, then the checks run in their old
  // order, so the same inputs give the same report or the same first error.
  const [storeRead, stateRead, liveRead] = await Promise.allSettled([phase('binding.store-record', () => readSiteBinding(store)), phase('binding.state-record', () => readStateBinding(site.stateDir)), phase('binding.live-ref', () => bucketHasLive(store))]);
  if (storeRead.status === 'rejected') throw storeRead.reason;
  if (stateRead.status === 'rejected') throw stateRead.reason;
  const storeRecord = storeRead.value;
  const stateRecord = stateRead.value;
  if (storeRecord) checkStoreRecord(storeRecord, site);
  if (stateRecord) checkStateRecord(stateRecord, site);
  if (liveRead.status === 'rejected') throw liveRead.reason;
  const hasLive = liveRead.value;
  const database = stateRecord ? null : await phase('binding.database', () => inspectDatabase(site.dbPath));
  const report: BindingReport = { intent, store: storeRecord, state: stateRecord, database, live: hasLive, create: { store: false, state: false } };

  if (intent === 'init') {
    if (!storeRecord && hasLive) {
      throw new SiteBindingError(
        'SITE_NOT_ADOPTED',
        `Bucket ${site.store.bucket} already holds a published site (refs/live.json) but no ${SITE_BINDING_KEY}. ` +
          `If it is this site's existing single-site installation, run \`foliwake site adopt --site ${site.id}\`; otherwise fix "storage" in the project configuration. Nothing was changed.`,
      );
    }
    if (!stateRecord) {
      refuseUnboundHistory(site, database, storeRecord
        ? `Run \`foliwake site adopt --site ${site.id}\` if that database belongs to this site, or point "stateDir" at a fresh directory.`
        : 'Point "stateDir" at a fresh directory for this site.');
    }
    report.create = { store: !storeRecord, state: !stateRecord };
    return report;
  }

  if (intent === 'use') {
    if (!storeRecord) {
      throw new SiteBindingError(
        'SITE_NOT_ADOPTED',
        hasLive
          ? `Bucket ${site.store.bucket} holds a published site but is not bound to site "${site.id}". Run \`foliwake site adopt --site ${site.id}\` to adopt it. Nothing was changed.`
          : `Site "${site.id}" is not initialized in bucket ${site.store.bucket} (no ${SITE_BINDING_KEY}). Run \`foliwake code prepare --site ${site.id}\` first (it makes release 1). Nothing was changed.`,
      );
    }
    if (!stateRecord) {
      throw new SiteBindingError(
        'SITE_NOT_ADOPTED',
        `State directory ${site.stateDir} is not bound to site "${site.id}" although its bucket is. ` +
          `If this is the site's state directory (for example a new machine or a restored backup), run \`foliwake site adopt --site ${site.id}\` to attach it; otherwise fix "stateDir". Nothing was changed.`,
      );
    }
    return report;
  }

  // adopt (validation only; adoptSite() performs the checks that need the chain).
  if (!storeRecord && !hasLive) {
    throw new SiteBindingError(
      'SITE_NOT_ADOPTED',
      `Bucket ${site.store.bucket} holds no published site (no refs/live.json); there is nothing to adopt. Run \`foliwake code prepare --site ${site.id}\` instead (it makes release 1). Nothing was changed.`,
    );
  }
  return report;
}

// Writes `bytes` to `file` only if it does not exist (atomic: temp + link).
async function createFileOnce(file: string, bytes: Uint8Array): Promise<boolean> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(temp, bytes, { flag: 'wx' });
  try {
    await link(temp, file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; // fs/promises rejects with a system error
    throw error;
  } finally {
    await unlink(temp).catch(() => {});
  }
}

// Create-only store binding. A concurrent writer for the same site/target is
// fine; anything else is a conflict.
export async function writeStoreBinding(store: Pick<Store, 'get' | 'putCreateOnly'>, site: BindingSite, { createdAt, adopted }: { createdAt: string; adopted: boolean }): Promise<StoreBindingRecord> {
  const record = storeBindingRecord({ site: site.id, storageTarget: site.storageTarget, createdAt, adopted });
  const result = await store.putCreateOnly(SITE_BINDING_KEY, canonicalBytes(record), 'application/json');
  if (result.status === 'created') return record;
  const existing = await readSiteBinding(store);
  if (!existing) throw new SiteBindingError('SITE_BINDING_CONFLICT', `${SITE_BINDING_KEY} reported as existing but cannot be read.`);
  checkStoreRecord(existing, site);
  return existing;
}

export async function writeStateBinding(site: BindingSite, { createdAt, adopted }: { createdAt: string; adopted: boolean }): Promise<StateBindingRecord> {
  const record = stateBindingRecord({ site: site.id, storageTarget: site.storageTarget, createdAt, adopted });
  const created = await createFileOnce(stateBindingPath(site.stateDir), canonicalBytes(record));
  if (created) return record;
  const existing = await readStateBinding(site.stateDir);
  // The file existed a moment ago. If it has vanished since, fail as reading
  // its fields always did (a TypeError), not with a binding error.
  if (!existing) throw new TypeError("Cannot read properties of null (reading 'site')");
  checkStateRecord(existing, site);
  return existing;
}

/**
 * The binding check used by the site context. Throws SiteBindingError (and
 * writes nothing) on refusal. For `init`, creates the missing bindings once
 * every check passed (store first: the bucket's create-only write decides a
 * race between two configurations).
 */
export async function checkBinding({ store, site, intent, now = () => new Date() }: { store: Pick<Store, 'get' | 'putCreateOnly'>; site: BindingSite; intent: BindingIntent; now?: () => Date }): Promise<BindingReport> {
  const report = await inspectBinding({ store, site, intent });
  if (intent === 'init') {
    const createdAt = now().toISOString();
    if (report.create.store) report.store = await writeStoreBinding(store, site, { createdAt, adopted: false });
    if (report.create.state) report.state = await writeStateBinding(site, { createdAt, adopted: false });
  }
  return report;
}

/** describeBinding(): never throws a SiteBindingError. */
export interface BindingSummary {
  store: StoreBindingRecord | null;
  state: StateBindingRecord | null;
  ok: boolean;
  problem: { code: SiteBindingErrorCode; message: string } | null;
}

/**
 * Non-throwing summary for read-only commands (`site list`, `status`):
 * { store, state, ok, problem: { code, message } | null }.
 */
export async function describeBinding({ store, site }: { store: Pick<Store, 'get'>; site: BindingSite }): Promise<BindingSummary> {
  const out: BindingSummary = { store: null, state: null, ok: false, problem: null };
  try {
    const report = await inspectBinding({ store, site, intent: 'use' });
    out.store = report.store;
    out.state = report.state;
    out.ok = true;
  } catch (error) {
    if (!(error instanceof SiteBindingError)) throw error;
    out.problem = { code: error.code, message: error.message };
    out.store = await readSiteBinding(store).catch(() => null);
    out.state = await readStateBinding(site.stateDir).catch(() => null);
  }
  return out;
}
