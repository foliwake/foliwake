// Replay of the catalog journal (docs/contracts/media-catalog.md §4): the state of a scope is the result of
// applying the entries of its authoritative chain, in order, to the empty state. Replay reads no clock and no
// setting: two machines replay one journal to one state. The chain itself is found by chain.ts; replay checks
// each entry against the one before it, and leaves to the chain the rules of the whole history (an epoch is never
// opened twice).
import type { Digest } from '../../shared/canonical.js';
import { ChangeVoid, applyChange } from '../rules/changes.js';
import { checkEntryShape, isOpening } from '../rules/entry-shape.js';
import { CatalogIntegrityError, digestOf } from '../rules/values.js';
import type { CatalogEntry, CatalogScope, CatalogState, VoidReason } from './types.js';

/** How far behind journal time a request may be and still apply (contract §3.2): exactly 24 hours applies. */
export const REQUEST_WINDOW_MS = 24 * 60 * 60 * 1000;

/** The state before the first entry of a scope. */
export function emptyState(scope: CatalogScope): CatalogState {
  return {
    schema: 'catalog-state/1',
    scope,
    epoch: null,
    seq: 0,
    journal_time: null,
    items: {},
    requests: {},
    jobs: {},
  };
}

interface Outcome {
  state: CatalogState;
  result: 'applied' | 'void';
  reason?: VoidReason;
}

function fail(entry: CatalogEntry, problem: string): never {
  throw new CatalogIntegrityError(`entry ${entry.seq}: ${problem}`);
}

const sameScope = (a: CatalogScope, b: CatalogScope): boolean => digestOf(a, 'a scope') === digestOf(b, 'a scope');

/** An opening continues the chain exactly where the epoch before it ends (contract §2.2). */
function requireOpening(state: CatalogState, entry: CatalogEntry, previousDigest: Digest | null): void {
  const open = entry.changes[0] as Extract<CatalogEntry['changes'][number], { op: 'epoch.open' }>;
  if (open.previous !== state.epoch) fail(entry, 'epoch.open does not name the epoch before it');
  if (entry.epoch === state.epoch) fail(entry, 'epoch.open opens the epoch it is in');
  if (open.last_seq !== state.seq) fail(entry, 'epoch.open does not name the last sequence');
  if (open.last_entry !== previousDigest) fail(entry, 'epoch.open does not name the last entry');
}

/** Fails when the entry is not the next one of this journal: scope, sequence, `prev` and epoch (§4.3). */
function requirePlace(state: CatalogState, entry: CatalogEntry, previousDigest: Digest | null): void {
  if (!sameScope(entry.scope, state.scope)) fail(entry, 'another scope');
  if (entry.seq !== state.seq + 1) fail(entry, `expected ${state.seq + 1}`);
  if (entry.prev !== previousDigest) fail(entry, 'prev is not the entry before it');
  if (isOpening(entry)) return requireOpening(state, entry, previousDigest);
  if (state.epoch === null) fail(entry, 'the first entry of a journal must open an epoch');
  if (entry.epoch !== state.epoch) fail(entry, 'another epoch');
}

const laterOf = (a: string | null, b: string): string => (a !== null && Date.parse(a) >= Date.parse(b) ? a : b);

/** The time an entry is judged at: the later of journal time and its own `request.at` (contract §3.2). */
export function judgedAt(state: CatalogState, at: string): string {
  return laterOf(state.journal_time, at);
}

/** The reason the request itself makes an entry void, or null (contract §4.2: reused, expired). */
export function requestVoid(state: CatalogState, request: { id: string; at: string }): VoidReason | null {
  if (Object.hasOwn(state.requests, request.id)) return 'request-reused';
  const age = Date.parse(judgedAt(state, request.at)) - Date.parse(request.at);
  return age > REQUEST_WINDOW_MS ? 'request-expired' : null;
}

/** All changes on a copy of the state, in order: applied together or not at all. */
function withChanges(state: CatalogState, entry: CatalogEntry): CatalogState {
  const next = structuredClone(state);
  for (const change of entry.changes) applyChange(next, change, entry);
  return next;
}

function outcomeOf(state: CatalogState, entry: CatalogEntry): Outcome {
  const refused = requestVoid(state, entry.request);
  if (refused) return { state, result: 'void', reason: refused };
  try {
    return { state: withChanges(state, entry), result: 'applied' };
  } catch (error) {
    if (!(error instanceof ChangeVoid)) throw error;
    return { state, result: 'void', reason: error.reason };
  }
}

/** The first record of a request id stands; a later entry with that id is recorded beside it (contract §4.2). */
function recordRequest(state: CatalogState, entry: CatalogEntry, outcome: Outcome): void {
  const { id, payload } = entry.request;
  const first = Object.hasOwn(state.requests, id) ? state.requests[id] : undefined;
  if (first) {
    first.later = [...(first.later ?? []), { seq: entry.seq, payload }];
    return;
  }
  const record = { seq: entry.seq, payload, result: outcome.result };
  state.requests[id] = outcome.reason ? { ...record, reason: outcome.reason } : record;
}

/** An opening is structural: never void, and the state after it is in the epoch it opens (contract §2.2). */
function requireOpened(entry: CatalogEntry, outcome: Outcome): void {
  if (outcome.result === 'void') fail(entry, `an opening cannot be void (${outcome.reason})`);
  if (outcome.state.epoch !== entry.epoch) fail(entry, 'the opening did not open its epoch');
}

/**
 * The state after one more entry; `previousDigest` is the digest of the entry before it (null before the first).
 * `state` is not changed. An entry that is not well formed, or not in its place, throws CatalogIntegrityError.
 */
export function applyEntry(state: CatalogState, value: unknown, previousDigest: Digest | null): CatalogState {
  checkEntryShape(value);
  const entry = value;
  requirePlace(state, entry, previousDigest);
  const outcome = outcomeOf(state, entry);
  if (isOpening(entry)) requireOpened(entry, outcome);
  // An applied outcome is a copy already; a void one is the state itself, which stays unchanged.
  const next = outcome.state === state ? structuredClone(state) : outcome.state;
  recordRequest(next, entry, outcome);
  next.seq = entry.seq;
  next.journal_time = judgedAt(state, entry.request.at);
  return next;
}

/** The state after `entries`, starting from `state`, whose last entry has the digest `previousDigest`. */
export function replayFrom(state: CatalogState, previousDigest: Digest | null, entries: unknown[]): CatalogState {
  let current = state;
  let previous = previousDigest;
  for (const entry of entries) {
    current = applyEntry(current, entry, previous);
    previous = digestOf(entry, `entry ${current.seq}`);
  }
  return current;
}

/** The state after every entry of an authenticated chain, from entry 1 (contract §4). */
export function replay(scope: CatalogScope, entries: unknown[]): CatalogState {
  return replayFrom(emptyState(scope), null, entries);
}
