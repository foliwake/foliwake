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
 * `base`: what the release had when `choice` was made; `now`: what it has now. Another source, version or address there
 * is a change that the choice would undo unseen: records or pictures of another publisher, or the work of other code.
 * No choice: the operation ends the lookup.
 */
export function lookupMove(base: LookupState | null, choice: LookupState | null, now: LookupState | null): LookupMove {
  if (isSame(now, choice)) return 'satisfied';
  return isSame(now, base) ? 'take' : 'conflict';
}

const isSame = (a: LookupState | null, b: LookupState | null): boolean =>
  a?.source === b?.source && a?.version === b?.version && a?.target === b?.target;

/**
 * The same for an update of a preview. Live code may change while it is prepared, and then the other preview has the same
 * source made by other code: that is no change by somebody else, and the update is made by that code too.
 */
export function previewMove(base: LookupState | null, choice: LookupState, now: LookupState | null): LookupMove {
  const isOfOtherCode = base !== null && now !== null && now.code !== base.code;
  const move = lookupMove(base, choice, now);
  return move === 'conflict' && isOfOtherCode ? lookupMove(base, choice, { ...now, version: base.version }) : move;
}
