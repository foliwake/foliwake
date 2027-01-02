// What withdrawing versions of a lookup would touch (docs/contracts/releases-delivery.md §3.10): read before it is
// asked for, so that whoever confirms it has seen the versions, their dates and their records.
import { type LookupHistory, type LookupMoment } from '@foliwake/release-formats/lookup-history';
import {
  lookupSummary,
  type LookupVersion,
  type LookupVersionId,
  lookupVersionKey,
  parseLookupVersion,
} from '@foliwake/release-formats/lookups';

import { PublishError } from '../publish/errors.js';
import { readHistory } from '../publish/lookup-objects.js';
import { createRecordReader, siteReleaseKey, type SiteReleaseRecord } from '../publish/records.js';
import { pastLookup, versionsToChange } from '../publish/withdraw-op.js';
import { mapBounded } from '../shared/bounded.js';
import { digestBytes } from '../shared/canonical.js';
import type { Store } from '../store/types.js';
import { readChannelRef } from './preview-changes.js';

/** The versions asked for: named ones, those that have a field, or (with neither) all of them. */
export interface WithdrawalQuery {
  collection: string;
  versions?: readonly LookupVersionId[] | undefined;
  field?: string | undefined;
  /** The withdrawn versions of these, to be answered again; otherwise those that are still answered. */
  undo: boolean;
}

export interface PlannedVersion {
  version: LookupVersionId;
  /** When it first went live, and when it was withdrawn (null: it is answered). */
  liveFrom: string;
  withdrawnAt: string | null;
  /** In all scopes; null: its stored object cannot be read. */
  records: number | null;
  isCurrent: boolean;
}

export interface WithdrawalPlan {
  /** The live release that was read: the `expectLive` of the withdrawal. */
  live: string;
  collection: string;
  target: string;
  /** Those that the withdrawal would change, in the order they went live. */
  versions: PlannedVersion[];
}

type Reads = Pick<Store, 'get'>;

const VERSION_READS = 16;

async function readVersion(store: Reads, id: LookupVersionId): Promise<LookupVersion | null> {
  const object = await store.get(lookupVersionKey(id));
  const isWhole = object.status === 'ok' && digestBytes(object.body) === `sha256:${id.slice('cp_'.length)}`;
  return isWhole ? parseLookupVersion(object.body) : null;
}

/** Of the versions of a history, those that the query names and that are not yet as it asks. */
function namedMoments(history: LookupHistory, { versions, undo }: WithdrawalQuery): LookupMoment[] {
  const all = history.versions.map((moment) => moment.version);
  const named = new Set(versionsToChange(history, versions ?? all, undo));
  return history.versions.filter((moment) => named.has(moment.version));
}

/** A version that cannot be read may have the field: nothing is left out unseen. */
function hasField(id: LookupVersionId, version: LookupVersion | null, field: string): boolean {
  if (version !== null) return version.fields.includes(field);
  const what = `The stored version ${id} is missing or damaged, so its fields are not known`;
  throw new PublishError('PUBLISH_LOOKUP_DAMAGED', `${what}. Name the versions to withdraw instead of a field.`);
}

export async function withdrawalPlan(store: Reads, query: WithdrawalQuery): Promise<WithdrawalPlan> {
  const { collection, field } = query;
  const ref = await readChannelRef(store, 'live');
  if (ref === null) throw new PublishError('PUBLISH_NOT_INITIALIZED', 'The site has no live release yet.');
  const live = (await createRecordReader(store)(siteReleaseKey(ref.site_release))) as SiteReleaseRecord;
  const entry = pastLookup(live, collection);
  const history = await readHistory(store, collection, entry);
  const withdrawnAt = new Map(history.withdrawn.map(({ version, at }) => [version, at]));
  const read = await mapBounded(namedMoments(history, query), VERSION_READS, async ({ version: id, at }) => ({
    id,
    at,
    version: await readVersion(store, id),
  }));
  const chosen = field === undefined ? read : read.filter(({ id, version }) => hasField(id, version, field));
  const versions = chosen.map(({ id, at, version }) => ({
    version: id,
    liveFrom: at,
    withdrawnAt: withdrawnAt.get(id) ?? null,
    records: version === null ? null : lookupSummary(id, version).count,
    isCurrent: entry.version === id,
  }));
  return { live: ref.site_release, collection, target: entry.target, versions };
}
