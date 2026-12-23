// What a request must be before a writer takes it (docs/contracts/media-catalog.md §3, §3.2): an id that carries
// its time, a time within 24 hours behind and 5 minutes ahead of this server's clock, a principal, and one to
// 2,000 changes of items. Only admission reads a clock; replay never does.
import { CatalogError } from '../errors.js';
import { digestOf, isObject, isString, timeOfRequestId } from '../rules/values.js';
import { REQUEST_WINDOW_MS } from './replay.js';
import type { CatalogRequest, ItemChange } from './types.js';

/** How far ahead of the server's clock a request's time may be. */
export const AHEAD_MS = 5 * 60 * 1000;
/** The most changes one entry takes. */
export const MAX_CHANGES = 2000;

/** A request as a caller sends it: its id (which carries its time), its principal and its changes. */
export interface CommitRequest {
  id: string;
  by: string;
  changes: ItemChange[];
}

/** A request taken for a commit: the request record of its entry, and its changes. */
export interface AdmittedRequest {
  request: CatalogRequest;
  changes: ItemChange[];
}

function invalid(message: string): never {
  throw new CatalogError('CATALOG_REQUEST_INVALID', message);
}

function admitTime(id: unknown, now: Date): string {
  const at = timeOfRequestId(id);
  if (at === null) invalid('The request id is not rq_<YYYYMMDDThhmmssZ>_<12 characters>.');
  const time = Date.parse(at);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== at.replace('Z', '.000Z')) {
    invalid('The request id does not carry a real time.');
  }
  if (now.getTime() - time > REQUEST_WINDOW_MS) {
    throw new CatalogError('CATALOG_REQUEST_EXPIRED', 'The request is more than 24 hours old. Make a new request.');
  }
  if (time - now.getTime() > AHEAD_MS) {
    throw new CatalogError('CATALOG_REQUEST_AHEAD', "The request's time is ahead of this server's clock.");
  }
  return at;
}

function admitChanges(changes: unknown): ItemChange[] {
  if (!Array.isArray(changes) || changes.length === 0) invalid('A request holds a list of at least one change.');
  if (changes.length > MAX_CHANGES) {
    throw new CatalogError('CATALOG_TOO_MANY_CHANGES', `One request takes at most ${MAX_CHANGES} changes.`);
  }
  if (changes.some((change) => !isObject(change) || change.op === 'epoch.open')) {
    invalid('A change is not a change of an item.');
  }
  // A copy of its own: a caller that changes its objects later changes nothing of what is written.
  return structuredClone(changes) as ItemChange[];
}

/** The request, admitted at `now`, or a CatalogError saying why not. The changes' shapes are checked at commit. */
export function admit(request: CommitRequest, now: Date): AdmittedRequest {
  const at = admitTime(request.id, now);
  if (!isString(request.by) || request.by.length === 0) invalid('The request names no principal.');
  const changes = admitChanges(request.changes);
  let payload;
  try {
    payload = digestOf(changes, 'the changes');
  } catch (error) {
    invalid(error instanceof Error ? error.message : 'The changes are not canonical JSON.');
  }
  return { request: { id: request.id, at, by: request.by, payload }, changes };
}
