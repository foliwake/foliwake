// Replay of the catalog journal (docs/contracts/media-catalog.md §4): the state of a scope is the result of
// applying the entries of its authoritative chain, in order, to the empty state. Replay reads no clock and no
// setting: two machines replay one journal to one state. The chain itself is found by chain.ts; replay checks
// each entry against the one before it, and leaves to the chain the rules of the whole history (an epoch is never
// opened twice).
//
// `Replay` owns its state and changes it in place, entry by entry: an entry is judged on an overlay of what it
// touches (rules/working.ts), then applied in place, so it costs its changes and the bytes of the values it changes.
// It is never handed out: `toState()` gives a copy. An entry that fails any check throws before anything changes.
import type { Digest } from '../../shared/canonical.js';
import { ChangeVoid, type VoidDetails, applyChange } from '../rules/changes.js';
import { checkEntryShape, isOpening } from '../rules/entry-shape.js';
import { CatalogIntegrityError, digestOf } from '../rules/values.js';
import { type StoredItem, Working, materializeItem } from '../rules/working.js';
import type { CatalogEntry, CatalogItem, CatalogScope, CatalogState, RequestRecord, VoidReason } from './types.js';

/** How far behind journal time a request may be and still apply (contract §3.2): exactly 24 hours applies. */
export const REQUEST_WINDOW_MS = 24 * 60 * 60 * 1000;

/** What an entry would do to the state it follows: apply, or be void (with the change that did not hold). */
export interface Outcome {
  result: 'applied' | 'void';
  reason?: VoidReason;
  /** The change that did not hold, by index, and what a refused writer is told. */
  failed?: { index: number; details: VoidDetails };
  working: Working | null;
}

function fail(entry: CatalogEntry, problem: string): never {
  throw new CatalogIntegrityError(`entry ${entry.seq}: ${problem}`);
}

const laterOf = (a: string | null, b: string): string => (a !== null && Date.parse(a) >= Date.parse(b) ? a : b);

function copyRecord(record: RequestRecord): RequestRecord {
  return record.later ? { ...record, later: record.later.map((row) => ({ ...row })) } : { ...record };
}

export class Replay {
  readonly scope: CatalogScope;
  epoch: string | null = null;
  seq = 0;
  journalTime: string | null = null;
  /** The digest of the entry the state ends at; null before entry 1. */
  last: Digest | null = null;
  readonly items = new Map<string, StoredItem>();
  readonly holders = new Map<string, string>();
  readonly #requests = new Map<string, RequestRecord>();
  readonly #scopeDigest: Digest;

  constructor(scope: CatalogScope) {
    this.scope = structuredClone(scope);
    this.#scopeDigest = digestOf(scope, 'the scope');
  }

  /** The first record of a request id, as a copy; undefined when the journal holds none. */
  request(id: string): RequestRecord | undefined {
    const record = this.#requests.get(id);
    return record ? copyRecord(record) : undefined;
  }

  /** The item with this id, as a copy; undefined when there is none. */
  item(id: string): CatalogItem | undefined {
    const item = this.items.get(id);
    return item ? materializeItem(item) : undefined;
  }

  /** The time an entry is judged at: the later of journal time and its own `request.at` (contract §3.2). */
  judgedAt(at: string): string {
    return laterOf(this.journalTime, at);
  }

  /** The state as a record of its own (contract §4): a copy, never the replay's own objects. */
  toState(): CatalogState {
    const items = Object.fromEntries([...this.items].map(([id, item]) => [id, materializeItem(item)]));
    const requests = Object.fromEntries([...this.#requests].map(([id, record]) => [id, copyRecord(record)]));
    const scope = structuredClone(this.scope);
    const { epoch, seq, journalTime: journal_time } = this;
    return { schema: 'catalog-state/1', scope, epoch, seq, journal_time, items, requests, jobs: {} };
  }

  /**
   * What `value` would do as the next entry, after every check of contract §4.3; nothing changes. Throws
   * CatalogIntegrityError for an entry that is not well formed or not in its place.
   */
  judge(value: unknown): { entry: CatalogEntry; outcome: Outcome } {
    checkEntryShape(value);
    const entry = value;
    this.#requirePlace(entry);
    const outcome = this.#outcomeOf(entry);
    if (isOpening(entry)) this.#requireOpened(entry, outcome);
    return { entry, outcome };
  }

  /** Applies `value` as the next entry. On any integrity failure the state stays as it was. */
  apply(value: unknown, digest: Digest = digestOf(value, 'an entry')): void {
    const { entry, outcome } = this.judge(value);
    outcome.working?.commit();
    this.#record(entry, outcome);
    this.journalTime = this.judgedAt(entry.request.at);
    this.seq = entry.seq;
    this.last = digest;
  }

  #requirePlace(entry: CatalogEntry): void {
    if (digestOf(entry.scope, 'the scope') !== this.#scopeDigest) fail(entry, 'another scope');
    if (entry.seq !== this.seq + 1) fail(entry, `expected ${this.seq + 1}`);
    if (entry.prev !== this.last) fail(entry, 'prev is not the entry before it');
    if (isOpening(entry)) return this.#requireOpening(entry);
    if (this.epoch === null) fail(entry, 'the first entry of a journal must open an epoch');
    if (entry.epoch !== this.epoch) fail(entry, 'another epoch');
  }

  /** An opening continues the chain exactly where the epoch before it ends (contract §2.2). */
  #requireOpening(entry: CatalogEntry): void {
    const open = entry.changes[0] as Extract<CatalogEntry['changes'][number], { op: 'epoch.open' }>;
    if (open.previous !== this.epoch) fail(entry, 'epoch.open does not name the epoch before it');
    if (entry.epoch === this.epoch) fail(entry, 'epoch.open opens the epoch it is in');
    if (open.last_seq !== this.seq) fail(entry, 'epoch.open does not name the last sequence');
    if (open.last_entry !== this.last) fail(entry, 'epoch.open does not name the last entry');
  }

  /** The reason the request itself makes an entry void, or null (contract §4.2: reused, expired). */
  #requestVoid(entry: CatalogEntry): VoidReason | null {
    if (this.#requests.has(entry.request.id)) return 'request-reused';
    const age = Date.parse(this.judgedAt(entry.request.at)) - Date.parse(entry.request.at);
    return age > REQUEST_WINDOW_MS ? 'request-expired' : null;
  }

  /** All changes in order on a working state: applied together or not at all. */
  #outcomeOf(entry: CatalogEntry): Outcome {
    const refused = this.#requestVoid(entry);
    if (refused) return { result: 'void', reason: refused, working: null };
    const working = new Working(this);
    for (const [index, change] of entry.changes.entries()) {
      try {
        applyChange(working, change, entry);
      } catch (error) {
        if (!(error instanceof ChangeVoid)) throw error;
        return { result: 'void', reason: error.reason, failed: { index, details: error.details }, working: null };
      }
    }
    return { result: 'applied', working };
  }

  /** An opening is structural: never void, and the state after it is in the epoch it opens (contract §2.2). */
  #requireOpened(entry: CatalogEntry, outcome: Outcome): void {
    if (outcome.result === 'void') fail(entry, `an opening cannot be void (${outcome.reason})`);
    if (outcome.working!.epoch !== entry.epoch) fail(entry, 'the opening did not open its epoch');
  }

  /** The first record of a request id stands; a later entry with that id is recorded beside it (contract §4.2). */
  #record(entry: CatalogEntry, outcome: Outcome): void {
    const { id, payload } = entry.request;
    const first = this.#requests.get(id);
    if (first) {
      // The records are this replay's own (callers get copies), so a later row is added in place.
      (first.later ??= []).push({ seq: entry.seq, payload });
      return;
    }
    const record: RequestRecord = { seq: entry.seq, payload, result: outcome.result };
    this.#requests.set(id, outcome.reason ? { ...record, reason: outcome.reason } : record);
  }
}

/** The state after every entry of an authenticated chain, from entry 1 (contract §4). */
export function replay(scope: CatalogScope, entries: unknown[]): CatalogState {
  const state = new Replay(scope);
  for (const entry of entries) state.apply(entry);
  return state.toState();
}
