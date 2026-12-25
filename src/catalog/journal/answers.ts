// The answer of a commit (docs/contracts/media-catalog.md §3.4): only ever the first record of the caller's request id
// in the replayed journal. A record with the caller's payload is its result; one with another payload is
// CATALOG_REQUEST_REUSED. Both are committed facts that no later error replaces.
import { CatalogError } from '../errors.js';
import type { AdmittedRequest } from './admission.js';
import type { Replay } from './replay.js';
import type { CatalogItem, CatalogState, RequestRecord, VoidReason } from './types.js';

/** The answer to a committed request: its first record in the journal. */
export type CommitAnswer = { result: 'applied'; seq: number } | { result: 'void'; reason: VoidReason; seq: number };

/** What a caller ties to one commit beside its changes, which stay the same on every retry. */
export interface CommitHooks {
  /**
   * The caller's own decision on the state its entry would follow: throws to refuse the request, and nothing of it is
   * written. It runs before the caller's candidate is created, and again whenever the journal advanced meanwhile (a
   * candidate of another writer adopted, say); never for a request the journal has a record of.
   */
  decide?(state: CatalogState): void;
  /** The items the request's entry changed, as that entry left them: told when this call sees the entry applied. */
  applied?(items: CatalogItem[]): void;
}

/** The answer a first record of the caller's id gives: its result, or CATALOG_REQUEST_REUSED for another payload. */
export function answerOfRecord(record: RequestRecord, admitted: AdmittedRequest): CommitAnswer {
  const { request } = admitted;
  if (record.payload !== request.payload) {
    const details = { request: request.id, seq: record.seq };
    throw new CatalogError('CATALOG_REQUEST_REUSED', 'This request id was used by another request.', details);
  }
  return record.result === 'applied'
    ? { result: 'applied', seq: record.seq }
    : { result: 'void', reason: record.reason!, seq: record.seq };
}

/** The caller's first record at `replay`: its answer, CATALOG_REQUEST_REUSED for another payload, or null. */
export function answerOf(replay: Replay, admitted: AdmittedRequest): CommitAnswer | null {
  const record = replay.request(admitted.request.id);
  return record ? answerOfRecord(record, admitted) : null;
}
