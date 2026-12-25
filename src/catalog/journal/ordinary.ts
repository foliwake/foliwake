// The policy of a commit's ordinary work (docs/contracts/media-catalog.md §3.4): every store call and every wait stops
// at the ordinary deadline; an unknown read is sent again a bounded number of times, then the round starts over;
// once the deadline is reached, unfinished work goes to the final reconciliation.
import type { Store } from '../../store/types.js';
import { type Budgets, type Clock, type CommitDeadlines, backoffDelay, sleepWithin } from './clock.js';
import { Halt, storeUnsupported, unknownRead } from './halt.js';
import { getWithin } from './io.js';
import type { ReadContext } from './reader.js';
import { type Checked, type Classified, classify } from './stored.js';

/** The commit reached its ordinary deadline or its lost-round bound: what is unfinished is reconciled. */
export class Reconcile extends Error {
  constructor() {
    super('reconcile');
    this.name = 'Reconcile';
  }
}

/** The operation was sent again as often as it may be: the commit starts its round over, after a backoff. */
export class RetryRound extends Error {
  constructor(readonly lost = false) {
    super('retry the round');
    this.name = 'RetryRound';
  }
}

export interface CommitContext extends ReadContext {
  budgets: Budgets;
  now: () => Date;
  /** Runs before the first write of a store that holds no catalog yet; a failure stops the commit unwritten. */
  founding?: (() => void) | undefined;
  /** Told as a commit begins another kind of work, and when that work must end (a time of `clock`). */
  onPhase?: ((phase: CommitPhase, endsAt: number) => void) | undefined;
}

/** The kinds of work of a commit call, each with a deadline of its own (contract §3.4). */
export type CommitPhase = 'readiness' | 'ordinary' | 'reconciliation';

export class Ordinary {
  #deadlines: CommitDeadlines;

  constructor(
    readonly context: CommitContext,
    deadlines: CommitDeadlines,
  ) {
    this.#deadlines = deadlines;
  }

  get deadlines(): CommitDeadlines {
    return this.#deadlines;
  }

  /** Moves both deadlines by `ms`: readiness does not count against the commit's own budget. */
  shift(ms: number): void {
    const { absolute, ordinary } = this.#deadlines;
    this.#deadlines = { absolute: absolute + ms, ordinary: ordinary + ms };
  }

  get clock(): Clock {
    return this.context.clock;
  }

  get store(): Store {
    return this.context.store;
  }

  /** The deadline of ordinary work: every call and wait of it ends there. */
  get deadline(): number {
    return this.deadlines.ordinary;
  }

  /** Refuses to start ordinary work once its deadline is reached. */
  requireTime(): void {
    if (this.clock.now() >= this.deadline) throw new Reconcile();
  }

  /** The backoff before retry `attempt`; reaching the deadline while waiting reconciles. */
  async pause(attempt: number): Promise<void> {
    const waited = await sleepWithin(this.clock, this.deadline, backoffDelay(attempt, this.context.budgets));
    if (!waited) throw new Reconcile();
  }

  /** Runs a read, sending it again while it is unknown, at most `retries` times; then the round starts over. */
  async readOp<T>(read: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      this.requireTime();
      try {
        return await read();
      } catch (error) {
        if (!(error instanceof Halt) || error.kind !== 'unknown') throw error;
        if (attempt >= this.context.budgets.retries) throw new RetryRound();
        await this.pause(attempt);
      }
    }
  }

  /** One get of `key`, classified by `check`; unknown and unsupported answers are halts. */
  async read<T>(key: string, check: (record: unknown) => Checked<T>): Promise<Classified<T>> {
    const outcome = await getWithin(this.store, this.clock, this.deadline, key);
    const found = classify(outcome, key, check);
    if (found.kind === 'unknown') throw unknownRead(found.reason);
    if (found.kind === 'unsupported') throw storeUnsupported(found.reason);
    return found;
  }
}
