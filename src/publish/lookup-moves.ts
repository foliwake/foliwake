// What an operation chose for a lookup, and what becomes of the choice when the release it started from moved on
// (docs/contracts/releases-delivery.md §3.10). One rule for both channels and for every operation that is tried again
// or meets another publisher. A version is the projection of its source by one code, so the code is part of it.
import { ownValue } from '../shared/own-value.js';
import { compiledBy } from './compilation-policy.js';
import type { LookupChoice } from './lookup-code.js';
import type { CodeReleaseId, SiteReleaseLookup, SiteReleaseRecord } from './records.js';

/** What a release has for a lookup, or an operation chose for it. */
export interface LookupState extends LookupChoice {
  target: string;
  /** The code that made the version of its source. */
  code: CodeReleaseId;
}

export const choiceOf = (entry: SiteReleaseLookup | undefined): LookupChoice | null =>
  entry?.source === undefined || entry.version === undefined ? null : { source: entry.source, version: entry.version };

/** Null: the release has no version of it. */
export function stateOf(release: SiteReleaseRecord | undefined, name: string): LookupState | null {
  const entry = ownValue(release?.lookups, name);
  const choice = choiceOf(entry);
  return choice === null ? null : { ...choice, target: entry!.target, code: compiledBy(release!) };
}

export type LookupMove = 'satisfied' | 'take' | 'conflict';

/**
 * `base`: what the release had when `choice` was made; `now`: what it has now. Another source there is a change by
 * somebody else, and the choice would undo it unseen. Another version of the same source is the work of other code, or,
 * with the same code, other pictures, which is a change by somebody else too.
 * No choice: the operation ends the lookup.
 */
export function lookupMove(base: LookupState | null, choice: LookupState | null, now: LookupState | null): LookupMove {
  const isThere = now?.source === choice?.source && now?.version === choice?.version && now?.target === choice?.target;
  if (isThere) return 'satisfied';
  const isSameRecords = now?.source === base?.source && now?.target === base?.target;
  const isSameVersion = now?.version === base?.version || now?.code !== base?.code;
  return isSameRecords && isSameVersion ? 'take' : 'conflict';
}
