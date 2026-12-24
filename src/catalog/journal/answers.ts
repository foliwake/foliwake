// The answer of a commit (docs/contracts/media-catalog.md §3.4): only ever the first record of the caller's request id
// in the replayed journal. A record with the caller's payload is its result; one with another payload is
// CATALOG_REQUEST_REUSED. Both are committed facts that no later error replaces.
import { CatalogError } from '../errors.js';
import type { AdmittedRequest } from './admission.js';
import type { Replay } from './replay.js';
import type { RequestRecord, VoidReason } from './types.js';

/** The answer to a committed request: its first record in the journal. */
export type CommitAnswer = { result: 'applied'; seq: number } | { result: 'void'; reason: VoidReason; seq: number };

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
