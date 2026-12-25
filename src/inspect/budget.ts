// The one budget object of an inspection request. It holds every limit (limits.ts), counts what was used, and keeps
// the request's clock and deadline. The boundary, the lanes, the sinks and the history walk all draw from it, so a
// limit is enforced in one place and reported once.
import type { InspectClock } from './clock.js';
import type { InspectLimits } from './limits.js';
import type { StopReason } from './stop.js';

/** What is counted one call at a time. */
export type Counter = 'records' | 'checks' | 'localReads' | 'historyRecords' | 'nodes' | 'edges';

/** What is counted in bytes or rows. */
export type Amount = 'recordBytes' | 'intentRows' | 'intentBytes' | 'outputBytes';

const STOP_OF: Readonly<Record<Counter | Amount, StopReason>> = Object.freeze({
  records: 'records',
  checks: 'checks',
  localReads: 'records',
  historyRecords: 'records',
  nodes: 'graph-size',
  edges: 'graph-size',
  recordBytes: 'record-bytes',
  intentRows: 'database',
  intentBytes: 'database',
  outputBytes: 'output-size',
});

/** What was used, as the answer reports it. */
export interface BudgetUse {
  records: number;
  recordBytes: number;
  checks: number;
  nodes: number;
  edges: number;
  refusedKeys: number;
  timeMs: number;
}

const ZERO: Readonly<Record<Counter | Amount, number>> = Object.freeze({
  records: 0,
  checks: 0,
  localReads: 0,
  historyRecords: 0,
  nodes: 0,
  edges: 0,
  recordBytes: 0,
  intentRows: 0,
  intentBytes: 0,
  outputBytes: 0,
});

/** Created once per request, at admission: the deadline starts then, before any storage is opened. */
export class RequestBudget {
  readonly limits: Readonly<InspectLimits>;
  readonly clock: InspectClock;
  readonly startedAt: number;
  /** The build deadline on `clock`. */
  readonly deadline: number;
  readonly #used: Record<Counter | Amount, number> = { ...ZERO };
  #refusedKeys = 0;
  #unusable = false;

  constructor(limits: InspectLimits, clock: InspectClock) {
    this.limits = Object.freeze({ ...limits });
    this.clock = clock;
    this.startedAt = clock.now();
    this.deadline = this.startedAt + limits.timeMs;
  }

  /** Takes one call of `counter`; false (nothing taken) when its limit is reached. */
  take(counter: Counter): boolean {
    if (this.#used[counter] >= this.limits[counter]) return false;
    this.#used[counter] += 1;
    return true;
  }

  /** Reserves `amount` of `what` before it is held; false (nothing reserved) when it would pass the limit. */
  admit(what: Amount, amount: number): boolean {
    if (!Number.isFinite(amount) || amount < 0) return false;
    if (this.#used[what] + amount > this.limits[what]) return false;
    this.#used[what] += amount;
    return true;
  }

  /** The stop a refusal of `what` gives. */
  stopOf(what: Counter | Amount): StopReason {
    return STOP_OF[what];
  }

  /** A key that no grammar allows was asked for. It is counted, never read. */
  refusedKey(): void {
    this.#refusedKeys += 1;
  }

  /**
   * Something the request met cannot be used: a read that failed, a record or a part of one that is not what it should
   * be, in any part of the build and whether or not the answer shows it.
   */
  unusable(): void {
    this.#unusable = true;
  }

  /** Whether everything met so far could be used. An answer is kept only then. */
  get usable(): boolean {
    return !this.#unusable;
  }

  used(what: Counter | Amount): number {
    return this.#used[what];
  }

  timeLeft(): number {
    return Math.max(0, this.deadline - this.clock.now());
  }

  expired(): boolean {
    return this.timeLeft() === 0;
  }

  /** The deadline of a phase that may use `share` of the time left now. */
  phaseDeadline(share: number): number {
    return this.clock.now() + share * this.timeLeft();
  }

  /** The busy timeout of a database query: its limit, and never past the deadline. */
  databaseBusyMs(): number {
    return Math.floor(Math.min(this.limits.databaseBusyMs, this.timeLeft()));
  }

  use(): BudgetUse {
    const used = this.#used;
    const timeMs = Math.round(this.clock.now() - this.startedAt); // an overrun is reported, not hidden
    const counts = { records: used.records, recordBytes: used.recordBytes, checks: used.checks };
    return { ...counts, nodes: used.nodes, edges: used.edges, refusedKeys: this.#refusedKeys, timeMs };
  }
}
