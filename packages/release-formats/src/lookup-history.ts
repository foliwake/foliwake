// The history of a lookup (docs/contracts/releases-delivery.md §3.10): every version that was live, and the withdrawn
// ones. A release that publishes a version adds it to the history of the release it replaces, so what committed live
// names lists exactly what was live, and an old version is proved by one read, not by a walk over releases.
import { canonicalBytes, type Digest, digestBytes } from '@foliwake/versioned-repository/canonical';

import { exactMembers, jsonOf } from './lookup-checks.js';
import { isLookupVersionId, LOOKUP_LIMITS, LookupRefused, type LookupVersionId } from './lookups.js';

export const LOOKUP_HISTORY_SCHEMA = 'lookup-history/1';

/** A version and the time it first went live, or was withdrawn. */
export interface LookupMoment {
  version: LookupVersionId;
  at: string;
}

export interface LookupHistory {
  schema: typeof LOOKUP_HISTORY_SCHEMA;
  collection: string;
  /** In the order they first went live. */
  versions: LookupMoment[];
  withdrawn: LookupMoment[];
}

export function emptyHistory(collection: string): LookupHistory {
  return { schema: LOOKUP_HISTORY_SCHEMA, collection, versions: [], withdrawn: [] };
}

const has = (moments: readonly LookupMoment[], version: string) => moments.some((item) => item.version === version);

export const wasLive = (history: LookupHistory, version: string): boolean => has(history.versions, version);
export const isWithdrawn = (history: LookupHistory, version: string): boolean => has(history.withdrawn, version);

/** The history with a version that goes live; the same one when the version was live before. */
export function withVersion(history: LookupHistory, version: LookupVersionId, at: string): LookupHistory {
  if (isWithdrawn(history, version)) throw new LookupRefused(`its version ${version} was withdrawn`);
  if (wasLive(history, version)) return history;
  if (history.versions.length >= LOOKUP_LIMITS.versions) {
    throw new LookupRefused(`it has ${LOOKUP_LIMITS.versions} versions, which is the limit`);
  }
  return { ...history, versions: [...history.versions, { version, at }] };
}

/** Versions that were live, withdrawn from now on. One that is withdrawn already keeps its time. */
export function withWithdrawn(history: LookupHistory, versions: readonly LookupVersionId[], at: string): LookupHistory {
  const unknown = versions.find((version) => !wasLive(history, version));
  if (unknown !== undefined) throw new LookupRefused(`its version ${unknown} was never live`);
  const open = [...new Set(versions)].filter((version) => !isWithdrawn(history, version));
  const added = open.map((version) => ({ version, at }));
  return added.length === 0 ? history : { ...history, withdrawn: [...history.withdrawn, ...added] };
}

/** Versions answered again. */
export function withoutWithdrawn(history: LookupHistory, versions: readonly LookupVersionId[]): LookupHistory {
  const left = history.withdrawn.filter((item) => !versions.includes(item.version));
  return left.length === history.withdrawn.length ? history : { ...history, withdrawn: left };
}

export function historyObject(history: LookupHistory): { digest: Digest; bytes: Buffer } {
  const bytes = canonicalBytes(history);
  return { digest: digestBytes(bytes), bytes };
}

const isTime = (value: unknown) => typeof value === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value);

/** Well-formed moments, each version once. */
function momentsOf(value: unknown): LookupMoment[] | null {
  if (!Array.isArray(value) || value.length > LOOKUP_LIMITS.versions) return null;
  const seen = new Set<unknown>();
  for (const item of value as unknown[]) {
    const moment = exactMembers(item, ['at', 'version']);
    if (moment === null || !isLookupVersionId(moment.version) || !isTime(moment.at)) return null;
    seen.add(moment.version);
  }
  return seen.size === value.length ? (value as LookupMoment[]) : null;
}

/** A stored history object of this collection, or null when its bytes are not one. */
export function parseLookupHistory(bytes: Uint8Array, collection: string): LookupHistory | null {
  const value = exactMembers(jsonOf(bytes), ['collection', 'schema', 'versions', 'withdrawn']);
  if (value === null || value.schema !== LOOKUP_HISTORY_SCHEMA || value.collection !== collection) return null;
  const versions = momentsOf(value.versions);
  const withdrawn = momentsOf(value.withdrawn);
  if (versions === null || withdrawn === null) return null;
  const live = new Set(versions.map((item) => item.version));
  if (!withdrawn.every((item) => live.has(item.version))) return null;
  return { schema: LOOKUP_HISTORY_SCHEMA, collection, versions, withdrawn };
}
