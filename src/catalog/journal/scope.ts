// What one process keeps of one catalog (docs/contracts/media-catalog.md §5): the last root it accepted, the state it
// authenticated and applied, the latch, and whether it checked genesis. It is a cache of the store: nothing here
// decides a commit that the store would decide otherwise, and a process that loses it replays again.
import type { Digest } from '../../shared/canonical.js';
import type { StoreToken } from '../../store/types.js';
import type { CatalogError } from '../errors.js';
import type { Clock } from './clock.js';
import type { Replay } from './replay.js';
import type { CatalogEntry, RootRecord } from './types.js';

/** A root this process accepted: its record, its exact bytes and the token they were read or written with. */
export interface ObservedRoot {
  root: RootRecord;
  bytes: Buffer;
  token: StoreToken;
}

/**
 * Told what the process learns of entry keys: `applied`, the committed chain at that sequence is known; `read`, the
 * key holds an entry with that digest (a create-only key holds one object, whether or not the chain names it yet).
 */
export interface EntryListener {
  /** `replay` has applied `entry`: its first record of the entry's request id is a committed fact from now on. */
  applied(epoch: string, seq: number, digest: Digest, entry: CatalogEntry, replay: Replay): void;
  read(epoch: string, seq: number, digest: Digest): void;
}

export class ScopeState {
  /** The last root accepted; stored before the next store call, also when the replay after it fails. */
  observed: ObservedRoot | null = null;
  /** The state authenticated and applied, through its last entry; null until a replay succeeded. */
  replayed: Replay | null = null;
  /** Set by evidence, an unsupported store or root, or a changed root: every call is refused until restart. */
  latch: CatalogError | null = null;
  genesisChecked = false;
  #listener: EntryListener | null = null;

  /** Applies an authenticated entry, telling the listener; a failure drops the state (it is replayed again). */
  apply(entry: CatalogEntry, digest: Digest): void {
    const replay = this.replayed!;
    try {
      replay.apply(entry, digest);
    } catch (error) {
      this.replayed = null;
      throw error;
    }
    this.#listener?.applied(replay.epoch!, replay.seq, digest, entry, replay);
  }

  /** Installs a replay built from entry 1, telling the listener of the entries of the current epoch. */
  install(replay: Replay, applied: readonly { entry: CatalogEntry; digest: Digest }[]): void {
    this.replayed = replay;
    for (const { entry, digest } of applied) this.#listener?.applied(entry.epoch, entry.seq, digest, entry, replay);
  }

  /** A valid entry with `digest` was read at the key of `epoch`, `seq`. */
  noteRead(epoch: string, seq: number, digest: Digest): void {
    this.#listener?.read(epoch, seq, digest);
  }

  /** Runs `work` with `listener` told of entry keys; one invocation at a time holds the scope. */
  async observing<T>(listener: EntryListener, work: () => Promise<T>): Promise<T> {
    this.#listener = listener;
    try {
      return await work();
    } finally {
      this.#listener = null;
    }
  }
}

/** A turn of the limiter that did not come before its deadline: the call never ran. */
export const NO_TURN = Symbol('no turn before the deadline');

/**
 * At most `max` calls at once; the rest wait their turn, each no longer than its own deadline. One limit per scope for
 * all its reads, shared by every handle of the process, so a waiter never inherits another call's budget.
 */
export class Limiter {
  #running = 0;
  readonly #waiting = new Set<() => void>();

  constructor(private readonly max: number) {}

  /** Runs `work` in a turn; NO_TURN when no turn came before `deadline` (a time of `clock`). */
  async run<T>(work: () => Promise<T>, clock?: Clock, deadline = Infinity): Promise<T | typeof NO_TURN> {
    if (this.#running >= this.max && !(await this.#turn(clock, deadline))) return NO_TURN;
    this.#running += 1;
    try {
      return await work();
    } finally {
      this.#running -= 1;
      this.#next();
    }
  }

  /** Waits for a turn until `deadline`: true when one came. */
  #turn(clock: Clock | undefined, deadline: number): Promise<boolean> {
    return new Promise((resolve) => {
      const remaining = clock === undefined || deadline === Infinity ? null : deadline - clock.now();
      let timer: NodeJS.Timeout | undefined;
      const take = () => {
        clearTimeout(timer);
        resolve(true);
      };
      this.#waiting.add(take);
      if (remaining === null) return;
      timer = setTimeout(
        () => {
          this.#waiting.delete(take);
          resolve(false);
        },
        Math.max(0, remaining),
      );
    });
  }

  #next(): void {
    const [first] = this.#waiting;
    if (first === undefined) return;
    this.#waiting.delete(first);
    first();
  }
}
