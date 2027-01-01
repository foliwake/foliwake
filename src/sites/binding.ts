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
import { link, mkdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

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
  readSiteBinding,
  readStateBinding,
  stateBindingPath,
  stateBindingRecord,
  storeBindingRecord,
} from './binding-records.js';
import { type DatabaseReport, inspectDatabase } from './binding-database.js';
import { type BindingReport, checkStateRecord, checkStoreRecord, readBindings, storeReads } from './binding-checks.js';
import { checkUseBinding } from './binding-use.js';
import { refuseUnfinishedReset } from './unfinished-reset.js';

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
export { type BindingReads, type BindingReport } from './binding-checks.js';
export { checkUseBinding } from './binding-use.js';
export {
  type DatabaseBranchOperation,
  type DatabaseOperation,
  type DatabaseReport,
  inspectDatabase,
} from './binding-database.js';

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
  if (!['init', 'use', 'adopt'].includes(intent))
    throw new TypeError(`checkBinding: unknown intent ${JSON.stringify(intent)}`);
  if (intent === 'use') return checkUseBinding(storeReads(store, site), site);
  const { storeRecord, stateRecord, hasLive } = await readBindings(storeReads(store, site), site);
  if (!stateRecord) await refuseUnfinishedReset(site);
  const database = stateRecord ? null : await phase('binding.database', () => inspectDatabase(site.dbPath));
  const report: BindingReport = {
    intent,
    store: storeRecord,
    state: stateRecord,
    database,
    live: hasLive,
    create: { store: false, state: false },
  };

  if (intent === 'init') {
    if (!storeRecord && hasLive) {
      throw new SiteBindingError(
        'SITE_NOT_ADOPTED',
        `Bucket ${site.store.bucket} already holds a published site (refs/live.json) but no ${SITE_BINDING_KEY}. ` +
          `If it is this site's existing single-site installation, run \`foliwake site adopt --site ${site.id}\`; otherwise fix "storage" in the project configuration. Nothing was changed.`,
      );
    }
    if (!stateRecord) {
      refuseUnboundHistory(
        site,
        database,
        storeRecord
          ? `Run \`foliwake site adopt --site ${site.id}\` if that database belongs to this site, ` +
              'or point "stateDir" at a fresh directory.'
          : 'Point "stateDir" at a fresh directory for this site.',
      );
    }
    report.create = { store: !storeRecord, state: !stateRecord };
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
export async function writeStoreBinding(
  store: Pick<Store, 'get' | 'putCreateOnly'>,
  site: BindingSite,
  { createdAt, adopted }: { createdAt: string; adopted: boolean },
): Promise<StoreBindingRecord> {
  const record = storeBindingRecord({ site: site.id, storageTarget: site.storageTarget, createdAt, adopted });
  const result = await store.putCreateOnly(SITE_BINDING_KEY, canonicalBytes(record), 'application/json');
  if (result.status === 'created') return record;
  const existing = await readSiteBinding(store);
  if (!existing)
    throw new SiteBindingError('SITE_BINDING_CONFLICT', `${SITE_BINDING_KEY} reported as existing but cannot be read.`);
  checkStoreRecord(existing, site);
  return existing;
}

export async function writeStateBinding(
  site: BindingSite,
  { createdAt, adopted }: { createdAt: string; adopted: boolean },
): Promise<StateBindingRecord> {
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
export async function checkBinding({
  store,
  site,
  intent,
  now = () => new Date(),
}: {
  store: Pick<Store, 'get' | 'putCreateOnly'>;
  site: BindingSite;
  intent: BindingIntent;
  now?: () => Date;
}): Promise<BindingReport> {
  const report = await inspectBinding({ store, site, intent });
  if (intent === 'init') {
    // A bucket bound by a state that has its binding already carries that binding's moment. The two then tell
    // that this state bound this bucket, and not another installation with the same site and storage names.
    const createdAt = report.state?.created_at ?? now().toISOString();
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
export async function describeBinding({
  store,
  site,
}: {
  store: Pick<Store, 'get'>;
  site: BindingSite;
}): Promise<BindingSummary> {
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
