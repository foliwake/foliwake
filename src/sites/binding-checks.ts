// The reads and checks every binding check shares (binding.ts, binding-use.ts): the two binding records and the
// live ref, read together, then checked in one fixed order, so the same inputs give the same report or the same
// first error whichever intent asks.
import { phase } from '../observability/timings.js';
import type { Store } from '../store/types.js';
import type { DatabaseReport } from './binding-database.js';
import {
  type BindingIntent,
  type BindingSite,
  type StateBindingRecord,
  type StoreBindingRecord,
  SiteBindingError,
  bucketHasLive,
  readSiteBinding,
  readStateBinding,
} from './binding-records.js';

/** inspectBinding()/checkBinding() result: `create` says which bindings an `init` must write. */
export interface BindingReport {
  intent: BindingIntent;
  store: StoreBindingRecord | null;
  state: StateBindingRecord | null;
  database: DatabaseReport | null;
  live: boolean;
  create: { store: boolean; state: boolean };
}

/** Where a binding check reads: the bucket's records, and the state directory's binding record. */
export interface BindingReads {
  records: Pick<Store, 'get'>;
  stateBinding(): Promise<StateBindingRecord | null>;
}

/** The reads of a site's own bucket and state directory. */
export const storeReads = (store: Pick<Store, 'get'>, site: Pick<BindingSite, 'stateDir'>): BindingReads => ({
  records: store,
  stateBinding: () => readStateBinding(site.stateDir),
});

/** The bindings as read and checked: both records (null: absent) and whether the bucket has a live ref. */
export interface ReadBindings {
  storeRecord: StoreBindingRecord | null;
  stateRecord: StateBindingRecord | null;
  hasLive: boolean;
}

const describe = (record: { site: string; storage_target: string }): string =>
  `site "${record.site}" (${record.storage_target})`;

/** `site "<id>" (<storage target>)` of the site being checked. */
const thisSite = (site: BindingSite): string => `site "${site.id}" (${site.storageTarget})`;

const OWN_BUCKET =
  'Check "storage" for this site in the project configuration; every site needs its own bucket. Nothing was changed.';
const OWN_STATE =
  "Every site needs its own stateDir; never reuse another site's database. " +
  'Fix "stateDir" or "storage" in the project configuration. Nothing was changed.';

const isOtherSite = (record: { site: string; storage_target: string }, site: BindingSite): boolean =>
  record.site !== site.id || record.storage_target !== site.storageTarget;

export function checkStoreRecord(record: StoreBindingRecord, site: BindingSite): void {
  if (!isOtherSite(record, site)) return;
  const bound = `Bucket ${site.store.bucket} is bound to ${describe(record)}, not to ${thisSite(site)}.`;
  throw new SiteBindingError('SITE_BINDING_CONFLICT', `${bound} ${OWN_BUCKET}`, { store: record });
}

export function checkStateRecord(record: StateBindingRecord, site: BindingSite): void {
  if (!isOtherSite(record, site)) return;
  const owner = `State directory ${site.stateDir} belongs to ${describe(record)}, not to ${thisSite(site)}.`;
  throw new SiteBindingError('SITE_STATE_CONFLICT', `${owner} ${OWN_STATE}`, { state: record });
}

/**
 * The three reads, then the checks in their fixed order. The reads are independent point-in-time reads (nothing
 * here writes): they run concurrently and all settle before anything is decided. Then: a failed store read throws,
 * a failed state read throws, each record is checked against the site, and a failed live-ref read throws. The live
 * ref is always read, also when both records exist.
 */
export async function readBindings(reads: BindingReads, site: BindingSite): Promise<ReadBindings> {
  const [storeRead, stateRead, liveRead] = await Promise.allSettled([
    phase('binding.store-record', () => readSiteBinding(reads.records)),
    phase('binding.state-record', () => reads.stateBinding()),
    phase('binding.live-ref', () => bucketHasLive(reads.records)),
  ]);
  if (storeRead.status === 'rejected') throw storeRead.reason;
  if (stateRead.status === 'rejected') throw stateRead.reason;
  const storeRecord = storeRead.value;
  const stateRecord = stateRead.value;
  if (storeRecord) checkStoreRecord(storeRecord, site);
  if (stateRecord) checkStateRecord(stateRecord, site);
  if (liveRead.status === 'rejected') throw liveRead.reason;
  return { storeRecord, stateRecord, hasLive: liveRead.value };
}
