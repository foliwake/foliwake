// Entries a writer builds and adopts at `tip + 1` (docs/contracts/media-catalog.md §3.1). An entry there is a candidate
// until the root names it. A candidate another writer left is adopted only when it continues the tip, stays within the
// writer limits, and passes full contextual replay on the state at the tip (it applies or is void).
import type { Digest } from '../../shared/canonical.js';
import { schemaOf } from '../rules/entry-shape.js';
import { CatalogIntegrityError } from '../rules/values.js';
import { type AdmittedRequest, withinWriterLimits } from './admission.js';
import type { Outcome, Replay } from './replay.js';
import type { CatalogEntry, RootRecord } from './types.js';

/**
 * The candidate of `admitted` after the last entry of `replay` (at the tip of the root it was brought to): its bytes
 * are a pure function of the request, the scope, the epoch and the tip.
 */
export function buildCandidate(replay: Replay, admitted: AdmittedRequest): CatalogEntry {
  const { request, changes } = admitted;
  const { scope, epoch, seq, last } = replay;
  const schema = schemaOf(changes);
  return { schema, scope, epoch: epoch!, seq: seq + 1, prev: last, request, job: null, changes };
}

/** Why an entry at `tip + 1` is no candidate a writer adopts; null when it is one. */
export function adoptionProblem(replay: Replay, root: RootRecord, entry: CatalogEntry): string | null {
  if (entry.prev !== root.tip.entry) return 'its prev is not the tip';
  if (!withinWriterLimits(entry)) return 'it is over the writer limits';
  try {
    replay.judge(entry);
  } catch (error) {
    if (error instanceof CatalogIntegrityError) return error.message;
    throw error;
  }
  return null;
}

/** What the candidate would do on the state at the tip. */
export function judged(replay: Replay, entry: CatalogEntry): Outcome {
  return replay.judge(entry).outcome;
}

/** Whether an entry carries the caller's request: its id and its payload. */
export const carriesRequest = (entry: CatalogEntry, admitted: AdmittedRequest): boolean =>
  entry.request.id === admitted.request.id && entry.request.payload === admitted.request.payload;

/** A candidate to commit: the entry, its digest and its bytes. */
export interface Candidate {
  entry: CatalogEntry;
  digest: Digest;
  bytes: Buffer;
}
