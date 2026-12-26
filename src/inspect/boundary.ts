// The one read-only boundary of an inspection. Every read of a build passes it: store records, `head` checks, the
// state directory and the publisher database. Typed reads derive their keys from validated IDs; the raw store,
// paths and database handles stay inside. Each call is charged to the request budget and dispatched by the lanes of
// the phase that asks (`forPhase`).
//
// Opening is read-only: no bucket is created, no store is probed, no publisher is opened, nothing is adopted,
// recovered or replayed. A local folder without a store database is refused (STORE_UNAVAILABLE) and never
// initialised.

import { type Channel, type ContentReleaseId, type SiteReleaseId, channelPrefix } from '../publish/records.js';
import type { BindingReads } from '../sites/binding-checks.js';
import type { S3StoreOptions } from '../store/s3.js';
import type { Store } from '../store/types.js';
import type { RequestBudget } from './budget.js';
import {
  type InspectedDomain,
  type ProbeRef,
  isCatalogKey,
  isProbeKey,
  isProbeRef,
  recordTarget,
  usesTarget,
} from './keys.js';
import { type PhaseQueue, withinPhase } from './lanes.js';
import { type IntentsRead, readOpenIntents, readStateBindingWithin } from './local-reads.js';
import { type RecordRead, type RecordReadContext, meteredGet, readRecord } from './record-reads.js';
import { openReadOnlyStore } from './open-store.js';
import { InspectError, InspectStop } from './stop.js';
import { type ReadPrimitives, trackedStore } from './tracked-store.js';

/** What a `head` check answers. `unsupported`: the store has no `head`, and no call was made. */
export type HeadAnswer =
  | { status: 'present'; size: number; contentType: string | null }
  | { status: 'missing' }
  | { status: 'failed'; message: string }
  | { status: 'unsupported' };

/** Everything a phase of a build may read. */
export interface InspectStorage {
  siteBinding(): Promise<RecordRead>;
  ref(channel: Channel): Promise<RecordRead>;
  siteRelease(channel: Channel, id: SiteReleaseId): Promise<RecordRead>;
  contentRelease(channel: Channel, id: ContentReleaseId): Promise<RecordRead>;
  usesRecord(domain: InspectedDomain, digest: string): Promise<RecordRead>;
  evidence(id: SiteReleaseId): Promise<RecordRead>;
  /** Metered, allowlisted get for existing helpers that take Pick<Store, 'get'>. */
  readonly records: ReturnType<typeof meteredGet>;
  /** The reads of the binding check (binding-checks.ts), through this boundary. */
  readonly bindingReads: BindingReads;
  /** The store as the media catalog reads its journal: `get` only, each call under a lane of this phase. */
  catalogReads(): Pick<Store, 'get'>;
  openIntents(): IntentsRead;
  /** Existence and size of a stored object. Never a get. */
  head(probe: ProbeRef): Promise<HeadAnswer>;
}

/** The site an inspection opens, as its configuration names it. */
export interface InspectSite {
  store: S3StoreOptions;
  stateDir: string;
  dbPath: string;
}

export interface InspectionOptions {
  site: InspectSite;
  budget: RequestBudget;
  /** A store to read instead of the configured one (tests, a caller that holds it already). */
  store?: ReadPrimitives;
}

/** An open inspection: the boundary for each phase. close() lets the store go once the lanes have drained. */
export interface Inspection {
  forPhase(queue: PhaseQueue): InspectStorage;
  close(): void;
}

const KEY_REFUSED = (what: string) => new InspectError('INSPECT_KEY_REFUSED', `not a valid ${what}`);

/** The keys of the typed reads. Null: no record grammar allows the key its IDs give. */
const KEYS = {
  binding: () => 'site.json',
  ref: (channel: Channel) => `refs/${channel}.json`,
  siteRelease: (channel: Channel, id: string) => `${channelPrefix(channel)}site-releases/${id}.json`,
  contentRelease: (channel: Channel, id: string) => `${channelPrefix(channel)}content-releases/${id}.json`,
  evidence: (id: string) => `bindings/v1/evidence/${id}.json`,
};

/** A probe whose key still passes a grammar of stored objects; anything else is refused before any call, and counted. */
function probeKey(budget: RequestBudget, probe: ProbeRef): string {
  const key = isProbeRef(probe) ? probe.key : null;
  if (key !== null && isProbeKey(key)) return key;
  budget.refusedKey();
  throw KEY_REFUSED('probe');
}

async function headOf(context: RecordReadContext, key: string): Promise<HeadAnswer> {
  const { budget, queue, store } = context;
  const admit = () => (budget.take('checks') ? null : budget.stopOf('checks'));
  try {
    const result = await queue.run(admit, (scope) => trackedStore(store, scope).head!(key));
    if (result.status === 'missing') return { status: 'missing' };
    return { status: 'present', size: result.size, contentType: result.contentType };
  } catch (error) {
    if (error instanceof InspectStop) throw error;
    budget.unusable();
    return { status: 'failed', message: error instanceof Error ? error.message : String(error) };
  }
}

/** Reads `key` when a record grammar allows it; a refused key is counted as a record call, and never read. */
function typedRead(context: RecordReadContext, key: string | null, what: string): Promise<RecordRead> {
  if (key !== null && recordTarget(key) !== null) return readRecord(context, key);
  context.budget.take('records');
  context.budget.refusedKey();
  return Promise.reject(KEY_REFUSED(what));
}

/** What names the place of a store (storePlace): the catalog keeps one state per place and process. */
function placeFields(store: ReadPrimitives): object {
  const { kind, endpoint, bucket, root } = store as Partial<Record<'kind' | 'endpoint' | 'bucket' | 'root', unknown>>;
  return { kind, endpoint, bucket, root };
}

/**
 * The journal of the media catalog, read by the catalog itself. Nothing is dispatched once the phase or the build has
 * stopped, whenever the catalog comes to ask; a call in flight is aborted then, and no longer waited for by the
 * catalog, whose queue others wait in. These reads are not
 * charged to the record budget: a journal has no length an inspection could know before.
 */
function catalogReads({ store, budget, queue }: RecordReadContext): Pick<Store, 'get'> {
  const ended = new AbortController();
  void queue.whenStopped().then((reason) => ended.abort(new InspectStop(reason)));
  const get: Store['get'] = async (key, options) => {
    if (!isCatalogKey(key)) {
      budget.refusedKey();
      throw KEY_REFUSED('catalog key');
    }
    const signals = options?.signal ? [ended.signal, options.signal] : [ended.signal];
    const call = queue.run(
      () => null,
      ({ track }) => trackedStore(store, { signal: AbortSignal.any(signals), track }).get(key),
    );
    return withinPhase(queue, call);
  };
  return { ...placeFields(store), get };
}

function phaseStorage(context: RecordReadContext, site: InspectSite): InspectStorage {
  const read = (key: string | null, what: string) => typedRead(context, key, what);
  const records = meteredGet(context);
  return {
    siteBinding: () => read(KEYS.binding(), 'binding record'),
    ref: (channel) => read(KEYS.ref(channel), 'ref'),
    siteRelease: (channel, id) => read(KEYS.siteRelease(channel, id), 'site release'),
    contentRelease: (channel, id) => read(KEYS.contentRelease(channel, id), 'content release'),
    usesRecord: (domain, digest) => read(usesTarget(domain, digest)?.key ?? null, 'uses record'),
    evidence: (id) => read(KEYS.evidence(id), 'evidence record'),
    records,
    bindingReads: { records, stateBinding: () => readStateBindingWithin(context, site.stateDir) },
    catalogReads: () => catalogReads(context),
    openIntents: () => readOpenIntents(context, site.dbPath),
    head: async (probe) => {
      const key = probeKey(context.budget, probe);
      return context.store.head ? headOf(context, key) : { status: 'unsupported' };
    },
  };
}

/**
 * Opens an inspection of `site`. The budget's deadline is already running: it started at admission. Throws
 * InspectError('STORE_UNAVAILABLE') when the store cannot be opened read-only.
 */
export function openInspection({ site, budget, store }: InspectionOptions): Inspection {
  const opened = store ? { store, close: () => {} } : openReadOnlyStore(site.store, budget);
  return {
    forPhase: (queue) => phaseStorage({ store: opened.store, budget, queue }, site),
    close: () => opened.close(),
  };
}
