// Explicit adoption of an existing installation (binding.ts): the
// committed chains of the bucket, the state directory's history checked against them, then both
// bindings recorded with `adopted: true`.

import { SELECTION_ID_PATTERN, committedHistory, isValidLabel, selectionKey } from '@foliwake/release-formats/branches';
import { optionalPropertyOf, propertyOf, trustRecord } from '../publish/records.js';
import type { SiteRefRecord, SiteReleaseId, SiteReleaseRecord } from '../publish/records.js';
import type { Store } from '../store/types.js';
import {
  type Channel,
  createRawReader,
  refKey as channelRefKey,
  siteReleaseKey,
  channelPrefix,
} from '@foliwake/versioned-repository/foliwake-records';
import {
  type BindingSite,
  SiteBindingError,
  type StateBindingRecord,
  type StoreBindingRecord,
} from './binding-records.js';
import {
  type BindingReport,
  type DatabaseBranchOperation,
  type DatabaseReport,
  inspectBinding,
  writeStateBinding,
  writeStoreBinding,
} from './binding.js';

const MAX_CHAIN = 100000;

// A committed chain of one channel, read from its reference back to the root.
interface CommittedChain {
  ref: SiteRefRecord;
  releases: Array<{ id: SiteReleaseId; record: SiteReleaseRecord }>;
  ids: Set<unknown>;
  broken: (detail: string) => SiteBindingError;
}

// Reads a committed chain (live or preview) from its reference back to the
// root. Throws SITE_BINDING_CONFLICT when any record is missing or malformed.
// Through the raw reader (one GET per record; StoreError propagates); a record that is not JSON
// counts as malformed, as before.
async function readChain(
  store: Pick<Store, 'get'>,
  site: BindingSite,
  channel: Channel,
): Promise<CommittedChain | null> {
  const reader = createRawReader(store);
  const refKey = channelRefKey(channel);
  const ref = await reader.readRefRecord(channel);
  if (ref.status === 'missing') return null;
  const parsedHead = ref.status === 'ok' ? ref.value : undefined;
  const broken = (detail: string): SiteBindingError =>
    new SiteBindingError(
      'SITE_BINDING_CONFLICT',
      `Cannot adopt bucket ${site.store.bucket}: its committed history is not readable (${detail}). ` +
        'Adoption needs an intact chain; restore the missing objects or point "storage" at the right bucket. Nothing was changed.',
    );
  if (
    optionalPropertyOf(parsedHead, 'schema') !== 'site-ref/1' ||
    typeof propertyOf(parsedHead, 'site_release') !== 'string'
  )
    throw broken(`${refKey} is not a site-ref/1 record`);
  const head = trustRecord('site-ref', parsedHead); // schema and site_release checked above
  const releases: CommittedChain['releases'] = [];
  for (let id: SiteReleaseId | null = head.site_release; id;) {
    if (releases.length >= MAX_CHAIN) throw broken('the chain does not end');
    const key = siteReleaseKey(id, channelPrefix(channel));
    const object = await reader.readSiteReleaseRecord(channel, id);
    const parsed = object.status === 'ok' ? object.value : undefined;
    if (optionalPropertyOf(parsed, 'schema') !== 'site-release/1')
      throw broken(`${key} is ${object.status === 'missing' ? 'missing' : 'malformed'}`);
    const record = trustRecord('site-release', parsed); // schema checked above
    releases.push({ id, record });
    id = record.parent;
  }
  return { ref: head, releases, ids: new Set<unknown>(releases.map((r) => r.id)), broken };
}

// `set.has(value)` of a chain's IDs; false without a chain.
const inChain = (chain: CommittedChain | null, value: unknown): boolean => chain?.ids.has(value) ?? false;

/** adoptSite() outcome (`live`, `preview`, `database` and `missingProvenance` when it adopted). */
export interface AdoptResult {
  site: string;
  storageTarget: string;
  requestedBy: string | null;
  state: 'noop' | 'adopted' | 'state_attached';
  message?: string;
  live?: { generation: number; siteRelease: SiteReleaseId; legacySite: string | null; chainLength: number } | null;
  preview?: { generation: number; siteRelease: SiteReleaseId; chainLength: number } | null;
  database?:
    | {
        existed: true;
        operations: number;
        committed: number;
        open: number;
        pendingInvalidations: unknown;
        openBranchOperations: number;
      }
    | { existed: true; bound: true }
    | { existed: false };
  missingProvenance?: { sourceRevision: string[]; sourceRepository: string[] };
  bindings: { store: StoreBindingRecord; state: StateBindingRecord };
}

/**
 * Explicit adoption of an existing single-site installation
 *. Validates the bucket's committed chain and the
 * state directory, then records both bindings with `adopted: true`. Publishes
 * nothing; refs, releases, pending jobs and provenance are untouched. Missing
 * older provenance is reported, never invented.
 *
 * Also attaches an unbound state directory to a bucket already bound to this
 * site (new machine, restored backup) under the same checks.
 */
export async function adoptSite({
  store,
  site,
  requestedBy = null,
  now = () => new Date(),
}: {
  store: Pick<Store, 'get' | 'putCreateOnly'>;
  site: BindingSite;
  requestedBy?: string | null;
  now?: () => Date;
}): Promise<AdoptResult> {
  const report = await inspectBinding({ store, site, intent: 'adopt' });
  const base = { site: site.id, storageTarget: site.storageTarget, requestedBy };
  if (report.store && report.state) {
    return {
      ...base,
      state: 'noop',
      message: `Site "${site.id}" is already bound to ${site.storageTarget} and ${site.stateDir}; nothing to adopt.`,
      bindings: { store: report.store, state: report.state },
    };
  }

  const live = await readChain(store, site, 'live');
  const preview = await readChain(store, site, 'preview');
  if (live) {
    const head = live.releases[0].record;
    for (const key of [`content-releases/${head.content_release}.json`]) {
      if ((await store.get(key)).status !== 'ok') throw live.broken(`${key} is missing`);
    }
    for (const cd of new Set(live.releases.map((r) => r.record.code_release))) {
      if ((await store.get(`code-releases/${cd}.json`)).status !== 'ok')
        throw live.broken(`code-releases/${cd}.json is missing`);
    }
  }

  // State: an unbound directory must be empty or hold this bucket's history.
  const database = report.state ? null : report.database;
  if (database) {
    const foreign = await foreignOperations(store, database, live, preview);
    if (foreign.length > 0) {
      throw new SiteBindingError(
        'SITE_STATE_CONFLICT',
        `The database in ${site.stateDir} records ${foreign.length} operation(s) that are not in bucket ${site.store.bucket}: ` +
          `${foreign.slice(0, 5).join(', ')}${foreign.length > 5 ? ', …' : ''}. It belongs to another site or bucket. ` +
          'Point "stateDir" at this site\'s own state (or a fresh directory) and run adoption again. Nothing was changed.',
        { foreign },
      );
    }
  }

  // Provenance report (unknown values stay unknown).
  const missingProvenance = missingProvenanceOf(live, database);

  const createdAt = now().toISOString();
  const bindings = {
    store: report.store ?? (await writeStoreBinding(store, site, { createdAt, adopted: true })),
    state: report.state ?? (await writeStateBinding(site, { createdAt, adopted: true })),
  };
  return adoptedResult({ base, report, live, preview, database, missingProvenance, bindings });
}

/** The outcome of an adoption that wrote its bindings: what the chains and the state directory held. */
function adoptedResult({
  base,
  report,
  live,
  preview,
  database,
  missingProvenance,
  bindings,
}: {
  base: Pick<AdoptResult, 'site' | 'storageTarget' | 'requestedBy'>;
  report: BindingReport;
  live: CommittedChain | null;
  preview: CommittedChain | null;
  database: DatabaseReport | null;
  missingProvenance: NonNullable<AdoptResult['missingProvenance']>;
  bindings: AdoptResult['bindings'];
}): AdoptResult {
  return {
    ...base,
    state: report.store ? 'state_attached' : 'adopted',
    live: live
      ? {
          generation: live.ref.generation,
          siteRelease: live.ref.site_release,
          legacySite: live.ref.site ?? null,
          chainLength: live.releases.length,
        }
      : null,
    preview: preview
      ? {
          generation: preview.ref.generation,
          siteRelease: preview.ref.site_release,
          chainLength: preview.releases.length,
        }
      : null,
    database: database
      ? {
          existed: true,
          operations: database.operations.length,
          committed: database.committed.length,
          open: database.open.length,
          pendingInvalidations: database.pendingInvalidations,
          openBranchOperations: database.openBranchOperations,
        }
      : report.state
        ? { existed: true, bound: true }
        : { existed: false },
    missingProvenance,
    bindings,
  };
}

// Operations of an unbound state database whose targets are not in this bucket's committed history.
async function foreignOperations(
  store: Pick<Store, 'get'>,
  database: DatabaseReport,
  live: CommittedChain | null,
  preview: CommittedChain | null,
): Promise<string[]> {
  const foreign: string[] = [];
  for (const row of database.committed) {
    const intent = row.intent;
    const target = propertyOf(intent, 'target');
    const targetRelease = optionalPropertyOf(target, 'site_release');
    const reconciledThrough = propertyOf(intent, 'reconciled_through');
    const codeRelease = propertyOf(intent, 'code_release');
    if (targetRelease) {
      const chain = propertyOf(intent, 'channel') === 'preview' ? preview : live;
      if (!inChain(chain, targetRelease)) foreign.push(`${row.operation_id} (${row.kind} → ${targetRelease})`);
    } else if (reconciledThrough) {
      if (!inChain(live, reconciledThrough)) foreign.push(`${row.operation_id} (${row.kind} → ${reconciledThrough})`);
    } else if (codeRelease && row.kind === 'code_prepare') {
      if ((await store.get(`code-releases/${codeRelease}.json`)).status !== 'ok')
        foreign.push(`${row.operation_id} (${row.kind} → ${codeRelease})`);
    }
  }
  await foreignBranchOperations(store, database, foreign);
  return foreign;
}

async function foreignBranchOperations(
  store: Pick<Store, 'get'>,
  database: DatabaseReport,
  foreign: string[],
): Promise<void> {
  // Branch selections must provably belong to this bucket.
  // Code IDs are content-derived, so two sites built from the same commit
  // share them: a code release existing here is no evidence. Selection IDs are
  // random and the selection record is uploaded before the branch CAS, so the
  // evidence is that record in this bucket (pending work) or the selection in
  // this bucket's committed branch history (finished work). A request that
  // never uploaded anything has no evidence and is refused; finish or discard
  // it with the original installation first. Otherwise recovery could replay
  // another site's branch into this bucket.
  const histories = new Map<unknown, Set<unknown>>();
  const historyOf = async (label: unknown): Promise<Set<unknown>> => {
    let history = histories.get(label);
    if (!history) {
      const chain = isValidLabel(label) ? await committedHistory(store, label).catch(() => []) : [];
      history = new Set<unknown>(chain.map((entry) => entry.selection));
      histories.set(label, history);
    }
    return history;
  };
  const uploadedHere = async (row: DatabaseBranchOperation, label: unknown, selection: unknown): Promise<boolean> => {
    try {
      // String(): the selection ID as the key template would render it.
      const result = await store.get(selectionKey(label, String(selection)));
      if (result.status !== 'ok') return false;
      const record: unknown = JSON.parse(result.body.toString('utf8'));
      return (
        optionalPropertyOf(optionalPropertyOf(record, 'operation'), 'id') === row.operation_id &&
        propertyOf(record, 'branch') === row.branch
      );
    } catch {
      return false;
    }
  };
  for (const row of database.branchOperations) {
    if (row.state === 'failed') continue;
    const target = propertyOf(row.intent, 'target') ?? {};
    const selection = propertyOf(target, 'selection');
    const what = `${row.operation_id} (${row.kind} ${row.branch} → ${propertyOf(target, 'code_release') ?? '?'}, ${row.state})`;
    // String(): RegExp.prototype.test converts its argument the same way.
    if (!isValidLabel(row.label ?? '') || !selection || !SELECTION_ID_PATTERN.test(String(selection))) {
      foreign.push(what);
    } else if (row.state === 'done') {
      if (!(await historyOf(row.label)).has(selection)) foreign.push(what);
    } else if (row.state === 'noop') {
      continue; // wrote nothing
    } else if (!(await uploadedHere(row, row.label, selection))) {
      foreign.push(
        `${what}: no evidence in this bucket — finish or discard it with the installation that started it (\`foliwake operation recover\`)`,
      );
    }
  }
}

function missingProvenanceOf(
  live: CommittedChain | null,
  database: DatabaseReport | null,
): { sourceRevision: string[]; sourceRepository: string[] } {
  const missingProvenance: { sourceRevision: string[]; sourceRepository: string[] } = {
    sourceRevision: [],
    sourceRepository: [],
  };
  if (live) {
    const known = new Set<unknown>((database?.provenance ?? []).map((p) => p.code_release));
    for (const cd of new Set(live.releases.map((r) => r.record.code_release))) {
      const withCode = live.releases.filter((r) => r.record.code_release === cd);
      if (
        !withCode.some(
          (r) => typeof r.record.source_revision === 'string' && r.record.source_revision.startsWith('git:'),
        ) &&
        !known.has(cd)
      ) {
        missingProvenance.sourceRevision.push(cd);
      }
      if (!withCode.some((r) => r.record.source_repository)) missingProvenance.sourceRepository.push(cd);
    }
  }
  return missingProvenance;
}
