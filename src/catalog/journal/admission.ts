// What a request must be before a writer takes it (docs/contracts/media-catalog.md §3.2, §3.3): its shape, a copy of
// its own, an id time within 24 hours behind and 5 minutes ahead of this server's clock, its payload digest, and an
// entry of at most 1,048,576 bytes wherever it lands. Admission runs before any store call and before the request
// waits for its turn; its failures are the caller's errors and write nothing. Only admission reads a clock.
import { canonicalBytes } from '../../shared/canonical.js';
import { CatalogError } from '../errors.js';
import { checkItemChange } from '../rules/entry-shape.js';
import {
  CatalogIntegrityError,
  MAX_RECORD_DEPTH,
  digestOf,
  isObject,
  isString,
  isTime,
  nestsWithin,
  sameKeys,
  timeOfRequestId,
} from '../rules/values.js';
import { MAX_SEQ } from './keys.js';
import { REQUEST_WINDOW_MS } from './replay.js';
import type { CatalogEntry, CatalogRequest, CatalogScope, ItemChange } from './types.js';

/** How far ahead of the server's clock a request's time may be. */
export const AHEAD_MS = 5 * 60 * 1000;
/** The most changes one request takes. */
export const MAX_CHANGES = 2000;
/** The most canonical bytes of an entry, measured with the largest envelope (contract §3.3). */
export const MAX_ENTRY_BYTES = 1_048_576;

/** A request as a caller sends it: its id (which carries its time), its principal and its changes. */
export interface CommitRequest {
  id: string;
  by: string;
  changes: ItemChange[];
}

/** A request taken for a commit: the request record of its entry, and its own copy of the changes. */
export interface AdmittedRequest {
  request: CatalogRequest;
  changes: ItemChange[];
}

function invalid(message: string): never {
  throw new CatalogError('CATALOG_REQUEST_INVALID', message);
}

/** The engine's own copy of a request, in canonical form: a caller that changes its object later changes nothing. */
function ownCopy(value: unknown): Record<string, unknown> {
  if (!nestsWithin(value, MAX_RECORD_DEPTH)) invalid(`A request nests deeper than ${MAX_RECORD_DEPTH} levels.`);
  let copy: unknown;
  try {
    copy = JSON.parse(canonicalBytes(value).toString('utf8'));
  } catch (error) {
    invalid(`A request is canonical JSON: ${error instanceof Error ? error.message : 'it is not'}.`);
  }
  if (!sameKeys(copy, ['by', 'changes', 'id'])) invalid('A request is {id, by, changes}.');
  return copy;
}

function admitChanges(scope: CatalogScope, changes: unknown): ItemChange[] {
  if (!Array.isArray(changes) || changes.length === 0) invalid('A request holds a list of at least one change.');
  if (changes.length > MAX_CHANGES) {
    throw new CatalogError('CATALOG_TOO_MANY_CHANGES', `One request takes at most ${MAX_CHANGES} changes.`);
  }
  try {
    changes.forEach((change, index) => checkItemChange(scope, change, index));
  } catch (error) {
    if (error instanceof CatalogIntegrityError) invalid(error.message);
    throw error;
  }
  return changes as ItemChange[];
}

/** The time an id carries, when it follows the grammar of contract §3 and names a real time. */
function idTime(id: unknown): string {
  const at = timeOfRequestId(id);
  if (at === null) invalid('The request id is not rq_<YYYYMMDDThhmmssZ>_<12 characters>.');
  if (!isTime(at)) invalid('The request id does not carry a real time.');
  return at;
}

/** Refuses a request whose time is more than 24 hours behind, or 5 minutes ahead of, the server's clock. */
function requireTimely(at: string, now: Date): void {
  const time = Date.parse(at);
  if (now.getTime() - time > REQUEST_WINDOW_MS) {
    throw new CatalogError('CATALOG_REQUEST_EXPIRED', 'The request is more than 24 hours old. Make a new request.');
  }
  if (time - now.getTime() > AHEAD_MS) {
    throw new CatalogError('CATALOG_REQUEST_AHEAD', "The request's time is ahead of this server's clock.");
  }
}

/**
 * The size of the largest entry these fields can make: the real scope, request and changes with the longest epoch id,
 * sequence and digest. Every real entry of them, at whatever tip it lands, is at most this long.
 */
export function largestEntryBytes(scope: unknown, request: unknown, changes: unknown): number {
  const envelope = {
    // Both schemas have names of one length.
    schema: 'catalog-entry/2',
    scope,
    epoch: `ep_${'0'.repeat(20)}`,
    seq: MAX_SEQ,
    prev: `sha256:${'0'.repeat(64)}`,
    request,
    job: null,
    changes,
  };
  return canonicalBytes(envelope).length;
}

/** Whether an entry stays within the writer limits (contract §3.3); a candidate over them is never adopted. */
export function withinWriterLimits(entry: CatalogEntry): boolean {
  if (entry.changes.length > MAX_CHANGES) return false;
  return largestEntryBytes(entry.scope, entry.request, entry.changes) <= MAX_ENTRY_BYTES;
}

/** The request, admitted at `now` for `scope`, or a CatalogError saying why not (contract §3.3, in that order). */
export function admit(scope: CatalogScope, value: CommitRequest, now: Date): AdmittedRequest {
  if (!isObject(value)) invalid('A request is {id, by, changes}.');
  const copy = ownCopy(value);
  const at = idTime(copy.id);
  if (!isString(copy.by) || copy.by.length === 0) invalid('The request names no principal.');
  const changes = admitChanges(scope, copy.changes);
  requireTimely(at, now);
  const request: CatalogRequest = { id: copy.id as string, at, by: copy.by, payload: digestOf(changes, 'changes') };
  if (largestEntryBytes(scope, request, changes) > MAX_ENTRY_BYTES) {
    const message = `The entry of this request would be larger than ${MAX_ENTRY_BYTES} bytes.`;
    throw new CatalogError('CATALOG_REQUEST_TOO_LARGE', message);
  }
  return { request, changes };
}

/** The payload digest of a list of changes, as a request's status is asked by. */
export function payloadOf(changes: readonly ItemChange[]): CatalogRequest['payload'] {
  return digestOf(changes, 'changes');
}
