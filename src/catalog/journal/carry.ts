// The journal of a site whose storage moves (docs/contracts/media-catalog.md §2.4). It is carried to a storage that
// never held a record of a catalog: marked as used first, then given the authenticated chain, entry by entry, then
// proved there by the journal's own reader with the limits of any other reader. `follow` does that and may run again
// after more was saved: only what is new is read then. `open` writes the opening of a new epoch and the root. It runs
// under the site's locks alone, so that a run that lost its move never writes over the root of a site that is live
// there.
//
// Nothing found in the new storage is ever trusted: each run opens an epoch of its own, over whatever root an earlier
// run left. The storage the site is on is only read.
import { type Digest, canonicalBytes, digestBytes, digestRecord } from '../../shared/canonical.js';
import type { Store } from '../../store/types.js';
import { checkEntryShape } from '../rules/entry-shape.js';
import { type Clock, DEFAULT_BUDGETS, monotonicClock } from './clock.js';
import { Halt } from './halt.js';
import { newEpochId, newRequestId, requestTime } from './ids.js';
import { type GetOutcome, createWithin, getWithin, swapWithin } from './io.js';
import { CATALOG_PREFIX, EPOCH_KEY, GENESIS_KEY, MAX_GENERATION, MAX_SEQ, USED_KEY, entryKey } from './keys.js';
import { type ReadContext, observeAbsent, observeRoot, syncTo } from './reader.js';
import { ROOT_SCHEMA } from './root.js';
import { Limiter, type ObservedRoot, ScopeState } from './scope.js';
import { recordBytes } from './stored.js';
import type { CatalogChange, CatalogEntry, CatalogScope, RootRecord } from './types.js';

/**
 * Why a journal cannot be carried now. `used`: the new storage held records of a catalog before; `damaged`: an ordinary
 * reader refuses the journal, in the old storage or as it is in the new one; `full`: it takes no further entry;
 * `unavailable`: a storage did not answer in the time a reader has. The last passes: the same move may go on later.
 */
export type CarryProblem = 'used' | 'damaged' | 'full' | 'unavailable';

export class JournalCarryError extends Error {
  readonly problem: CarryProblem;

  constructor(problem: CarryProblem, message: string) {
    super(message);
    this.name = 'JournalCarryError';
    this.problem = problem;
  }
}

export interface CarryOptions {
  from: Store;
  to: Store;
  scope: CatalogScope;
  /** The move, and when it was asked for: what the mark of the new storage says. */
  move: { id: string; startedAt: string };
  /** The principal that asked for the move: who opens the epoch. */
  by: string;
  now?: () => Date;
  clock?: Clock;
  /** How long one read of the whole journal may take: the budget of any reader. */
  readMs?: number;
}

/** What the caller of `follow` has a say in. */
export interface FollowHooks {
  /** Runs before the first request that could leave a record of a catalog in the new storage. */
  beforeMark?: () => void;
  /** Whether the run is to stop; asked before what is sent after the mark. */
  shouldStop?: () => boolean;
}

type Read = Extract<GetOutcome, { status: 'ok' | 'missing' }>;

const IN_FLIGHT = 16;
const CALL_MS = 60_000;
const TRIES = 5;
const PAUSE_MS = 250;

const unavailable = (message: string) => new JournalCarryError('unavailable', message);
const damaged = (message: string) => new JournalCarryError('damaged', message);

/** Runs a step of the journal's reader; what stops a reader stops the move. */
async function judged<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (!(error instanceof Halt)) throw error;
    throw error.kind === 'unknown' ? unavailable(error.message) : damaged(error.message);
  }
}

export class JournalCarry {
  readonly #options: Required<CarryOptions>;
  readonly #source: ReadContext;
  readonly #copy: ReadContext;
  /** The keys of a catalog the new storage had when this run looked. */
  #held = new Set<string>();
  /** Entries of the chain read from the old storage and not sent yet. */
  #unsent: CatalogEntry[] = [];
  #isMarked = false;
  /** The old storage's root whose history the new storage was proved to hold, and the one an epoch was opened after. */
  #proved: ObservedRoot | null = null;
  #opened: ObservedRoot | null = null;

  constructor(options: CarryOptions) {
    const defaults = { now: () => new Date(), clock: monotonicClock };
    this.#options = { ...defaults, readMs: DEFAULT_BUDGETS.readinessMs, ...options };
    const { from, to, scope, clock } = this.#options;
    const context = (store: Store) => ({
      store,
      scope,
      clock,
      limiter: new Limiter(IN_FLIGHT),
      state: new ScopeState(),
    });
    this.#source = context(from);
    this.#copy = context(to);
  }

  /** The mark of the new storage: the same bytes in every run of the move. */
  #mark(): Buffer {
    const { scope, move } = this.#options;
    return canonicalBytes({ schema: 'catalog-used/1', scope: { ...scope }, move: move.id, at: move.startedAt });
  }

  /**
   * Refuses a storage that holds any key of a catalog, but for what this very move put there: its own mark stands.
   * `keysBelow` lists the keys of the new storage below a prefix. Asked once the storage is bound to the site.
   */
  async requireUnused(keysBelow: (prefix: string) => Promise<string[]>): Promise<void> {
    this.#held = new Set(await keysBelow(CATALOG_PREFIX));
    if (this.#held.size === 0) return;
    const read = await this.#read(this.#options.to, USED_KEY);
    this.#isMarked = read.status === 'ok' && read.body.equals(this.#mark());
    if (!this.#isMarked) throw new JournalCarryError('used', 'the new storage holds keys of a catalog');
  }

  /**
   * Brings the new storage to the old one's journal as it is now, and proves it there. Answers false when it was
   * stopped. A site without a journal, or with a founding that stopped before its root, has nothing to carry.
   */
  async follow({ beforeMark = () => {}, shouldStop = () => false }: FollowHooks = {}): Promise<boolean> {
    const seen = await this.#sourceRoot();
    if (seen === null || this.#proved?.bytes.equals(seen.bytes)) return true;
    if (seen.root.tip.seq >= MAX_SEQ || seen.root.generation >= MAX_GENERATION) {
      throw new JournalCarryError('full', 'the journal has no sequence or generation left');
    }
    const committed = (entry: CatalogEntry) => void this.#unsent.push(entry);
    const listener = { committed, read: () => {} };
    const read = () => syncTo(this.#source, seen, this.#deadline());
    await judged(() => this.#source.state.observing(listener, read));
    beforeMark();
    await this.#markUsed();
    if (!(await this.#send(shouldStop))) return false;
    await this.#prove(seen);
    this.#proved = seen;
    return true;
  }

  /** Whether the old storage's root is still the one an epoch was opened after (or there is still none). */
  async isCurrent(): Promise<boolean> {
    const seen = await this.#sourceRoot();
    return seen === null ? this.#opened === null : (this.#opened?.bytes.equals(seen.bytes) ?? false);
  }

  /** Opens an epoch of this run after the proved history, and makes it the new storage's root. */
  async open(): Promise<void> {
    if (this.#proved === null || this.#opened === this.#proved) return;
    const { root } = this.#proved;
    const opening = this.#openingAfter(root);
    const bytes = recordBytes(opening);
    await this.#create(entryKey(opening.epoch, opening.seq), bytes);
    const ref = { seq: opening.seq, entry: digestBytes(bytes) };
    await this.#replaceRoot({
      schema: ROOT_SCHEMA,
      scope: root.scope,
      epoch: opening.epoch,
      previous: root.epoch,
      opening: ref,
      generation: root.generation + 1,
      state: 'active',
      tip: { ...ref },
      admin: null,
    });
    this.#opened = this.#proved;
  }

  readonly #deadline = (): number => this.#options.clock.now() + this.#options.readMs;

  /**
   * The old storage's root as an ordinary reader takes it; null when it holds no journal, or an unfinished founding.
   */
  #sourceRoot(): Promise<ObservedRoot | null> {
    return judged(async () => {
      const deadline = this.#deadline();
      const seen = await observeRoot(this.#source, deadline);
      if (seen.kind === 'root') return seen.root;
      const absent = await observeAbsent(this.#source, deadline);
      return absent.kind === 'present' ? absent.root : null;
    });
  }

  /** The mark stands before the first record of the journal is sent: whoever's mark stands owns the storage. */
  async #markUsed(): Promise<void> {
    if (this.#isMarked) return;
    await this.#create(USED_KEY, this.#mark(), () => new JournalCarryError('used', 'another mark stands there'));
    this.#isMarked = true;
  }

  /** Sends genesis and what was read of the chain; false when the run is to stop. */
  async #send(shouldStop: () => boolean): Promise<boolean> {
    if (!this.#held.has(GENESIS_KEY)) {
      const genesis = await this.#read(this.#options.from, GENESIS_KEY);
      if (genesis.status !== 'ok') throw damaged(`${GENESIS_KEY} is missing beside a root`);
      if (shouldStop()) return false;
      await this.#create(GENESIS_KEY, genesis.body);
      this.#held.add(GENESIS_KEY);
    }
    while (this.#unsent.length > 0) {
      if (shouldStop()) return false;
      const batch = this.#unsent.slice(0, IN_FLIGHT);
      await Promise.all(batch.map((entry) => this.#sendEntry(entry)));
      this.#unsent.splice(0, batch.length);
    }
    return true;
  }

  async #sendEntry(entry: CatalogEntry): Promise<void> {
    const key = entryKey(entry.epoch, entry.seq);
    if (!this.#held.has(key)) await this.#create(key, recordBytes(entry));
  }

  /** The walk and replay of the history `seen` names, over the new storage's own bytes. */
  async #prove(seen: ObservedRoot): Promise<void> {
    const { to } = this.#options;
    const root = { status: 'ok', body: seen.bytes, token: seen.token, contentType: null } as const;
    const get: Store['get'] = async (key, options) => (key === EPOCH_KEY ? root : to.get(key, options));
    const context = { ...this.#copy, store: { ...to, get } };
    await judged(async () => {
      const deadline = this.#deadline();
      const there = await observeRoot(context, deadline);
      if (there.kind === 'root') await syncTo(context, there.root, deadline);
    });
  }

  /** The opening after the proved history, judged as every entry is before it is written. */
  #openingAfter(root: RootRecord): CatalogEntry {
    const replay = this.#copy.state.replayed!;
    const at = replay.judgedAt(requestTime(this.#options.now()));
    const { seq, entry } = root.tip;
    const changes: CatalogChange[] = [{ op: 'epoch.open', previous: root.epoch, last_seq: seq, last_entry: entry }];
    const payload: Digest = digestRecord(changes);
    const request = { id: newRequestId(at), at, by: this.#options.by, payload };
    const place = { scope: root.scope, epoch: newEpochId(), seq: seq + 1, prev: entry };
    const opening: CatalogEntry = { schema: 'catalog-entry/1', ...place, request, job: null, changes };
    checkEntryShape(opening);
    replay.judge(opening);
    return opening;
  }

  /** One read, sent again while the storage does not answer. */
  #read(store: Store, key: string): Promise<Read> {
    return this.#retried(key, async (deadline) => {
      const got = await getWithin(store, this.#options.clock, deadline, key);
      if (got.status === 'ok' || got.status === 'missing') return got;
      if (got.status === 'unsupported' || got.status === 'integrity') throw damaged(`${key}: ${String(got.error)}`);
      return null;
    });
  }

  /** A create-only write to the new storage: the same bytes there count as written, others are `differs`. */
  #create(key: string, bytes: Buffer, differs = () => damaged(`${key} of the new storage holds other bytes`)) {
    const { to, clock } = this.#options;
    return this.#retried(key, async (deadline) => {
      if ((await createWithin(to, clock, deadline, key, bytes)).status === 'created') return true;
      const there = await getWithin(to, clock, deadline, key);
      if (there.status !== 'ok') return null;
      if (there.body.equals(bytes)) return true;
      throw differs();
    });
  }

  /**
   * Writes the root only over the one it read right before, or where there was none. A root that a dead run sent and
   * that lands meanwhile makes this write lose, and is written over; one that lands later finds another root than it
   * read.
   */
  #replaceRoot(root: RootRecord) {
    const { to, clock } = this.#options;
    const bytes = recordBytes(root);
    return this.#retried(EPOCH_KEY, async (deadline) => {
      const there = await getWithin(to, clock, deadline, EPOCH_KEY);
      if (there.status === 'missing') {
        const created = await createWithin(to, clock, deadline, EPOCH_KEY, bytes);
        return created.status === 'created' ? true : null;
      }
      if (there.status !== 'ok') return null;
      if (there.body.equals(bytes)) return true;
      const written = await swapWithin(to, clock, deadline, EPOCH_KEY, bytes, there.token);
      return written.status === 'ok' ? true : null;
    });
  }

  /** Runs `attempt` until it answers, a few times with a pause between; null: not yet. */
  async #retried<T>(what: string, attempt: (deadline: number) => Promise<T | null>): Promise<T> {
    for (let tried = 1; tried <= TRIES; tried += 1) {
      const answer = await attempt(this.#options.clock.now() + CALL_MS);
      if (answer !== null) return answer;
      if (tried < TRIES) await new Promise((resolve) => setTimeout(resolve, PAUSE_MS * tried));
    }
    throw unavailable(`${what}: the storage did not answer`);
  }
}
