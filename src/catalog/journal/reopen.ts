// The journal of a site whose storage moves (docs/contracts/media-catalog.md §2.4): its history proved whole in the new
// storage, a new epoch opened there, and the entries that came too late kept beside it. The move copies the keys itself
// (src/operations/storage-move); this module reads and judges them with the journal's own reader, and writes three
// things, all to the new storage: the opening, the root and quarantined entries. It runs under the site's state lease
// but for the first check, and `activate` only after the move's fence, when nobody else can write either storage.
import { type Digest, digestBytes, digestRecord } from '../../shared/canonical.js';
import type { Store } from '../../store/types.js';
import { checkEntryShape } from '../rules/entry-shape.js';
import { type Clock, monotonicClock } from './clock.js';
import { Halt, evidence, unknownRead } from './halt.js';
import { newEpochId, newRequestId, requestTime } from './ids.js';
import { type CreateOutcome, type GetOutcome, createWithin, getWithin, swapWithin } from './io.js';
import { EPOCH_KEY, GENESIS_KEY, MAX_GENERATION, MAX_SEQ, entryKey, quarantineKey } from './keys.js';
import { type ReadContext, observeRoot, syncTo } from './reader.js';
import type { Replay } from './replay.js';
import { type RootClass, ROOT_SCHEMA, classifyRoot } from './root.js';
import { Limiter, ScopeState } from './scope.js';
import { classify, entryCheck, recordBytes } from './stored.js';
import type { CatalogChange, CatalogEntry, CatalogScope, RootRecord } from './types.js';

/**
 * Why a journal cannot be moved now. `diverged`: the new storage does not hold this very history; `full`: the journal
 * takes no further entry; `changed`: the old storage's root moved while it was copied; `unavailable`: a storage did not
 * answer. The last two pass: the same move may go on later.
 */
export type ReopenProblem = 'diverged' | 'full' | 'changed' | 'unavailable';

export class JournalReopenError extends Error {
  readonly problem: ReopenProblem;

  constructor(problem: ReopenProblem, message: string) {
    super(message);
    this.name = 'JournalReopenError';
    this.problem = problem;
  }
}

const diverged = (message: string) => new JournalReopenError('diverged', message);
const unavailable = (message: string) => new JournalReopenError('unavailable', message);

export interface ReopenOptions {
  /** The storage the site is on, only ever read, and the one it moves to. */
  from: Store;
  to: Store;
  scope: CatalogScope;
  /** The principal that asked for the move: who opens the epoch. */
  by: string;
  now?: () => Date;
  clock?: Clock;
}

const READS_IN_FLIGHT = 16;
/** One walk of the whole history in the new storage, however long the journal is. */
const WALK_MS = 30 * 60_000;
/** One small read or write with its retries. */
const CALL_MS = 60_000;
const TRIES = 5;
const PAUSE_MS = 250;

/** The old storage's root as a move goes by it; `none`: no root (no journal, or a bootstrap that stopped). */
type Pinned = { kind: 'none' } | { kind: 'root'; read: Extract<GetOutcome, { status: 'ok' }>; root: RootRecord };

/** Where an entry of the chain is, and its digest. */
interface Link {
  epoch: string;
  digest: Digest;
}

const rootRecord = (scope: CatalogScope) => (record: unknown) => ({ ok: classifyRoot(record, scope) });

export class JournalReopening {
  readonly #options: Required<ReopenOptions>;
  readonly #state = new ScopeState();
  /** The chain as the new storage holds it, by sequence. */
  readonly #links: Link[] = [];
  #pinned: Pinned = { kind: 'none' };

  constructor(options: ReopenOptions) {
    this.#options = { now: () => new Date(), clock: monotonicClock, ...options };
  }

  /**
   * Reads the old storage's root, before the listing whose copy `check` then proves: a root is written after the entries
   * it names, so that listing holds them all.
   */
  async pin(): Promise<void> {
    this.#pinned = await this.#rootOf(this.#options.from);
  }

  /** Genesis is one record for the whole life of a journal: a storage with another one holds another journal. */
  async requireSameFounding(): Promise<void> {
    const [ours, theirs] = await Promise.all([
      this.#read(this.#options.from, GENESIS_KEY),
      this.#read(this.#options.to, GENESIS_KEY),
    ]);
    if (ours.status !== 'ok' || theirs.status !== 'ok' || ours.body.equals(theirs.body)) return;
    throw diverged(`${GENESIS_KEY} of the new storage founds another journal`);
  }

  /**
   * Proves that the new storage holds the whole history of the pinned root, by the journal's own walk and replay over
   * the new storage's bytes, and that its own root goes nowhere else. Again after more was copied: only what is new is
   * read then.
   */
  async check(): Promise<void> {
    await this.requireSameFounding();
    const theirs = await this.#rootOf(this.#options.to);
    if (this.#pinned.kind === 'none') {
      if (theirs.kind === 'none') return;
      throw diverged('the new storage holds a journal, the old one none');
    }
    await this.#walk(this.#pinned);
    if (theirs.kind === 'root') await this.#requireOnChain(theirs.root);
  }

  /** Whether the old storage's root is still the one that was pinned. */
  async isUnmoved(): Promise<boolean> {
    const now = await this.#rootOf(this.#options.from);
    const seen = this.#pinned;
    if (now.kind === 'root' && seen.kind === 'root') return now.read.body.equals(seen.read.body);
    return now.kind === seen.kind;
  }

  /** Refuses to go on when the root moved since it was pinned: asked after the last copy. */
  async requireUnmoved(): Promise<void> {
    if (!(await this.isUnmoved()))
      throw new JournalReopenError('changed', 'the root of the old storage moved while it was copied');
  }

  /** Whether the old storage held anything of a journal: a root, or a bootstrap that stopped before it. */
  async hasJournal(): Promise<boolean> {
    return this.#pinned.kind === 'root' || (await this.#read(this.#options.from, GENESIS_KEY)).status === 'ok';
  }

  /**
   * Opens a new epoch in the new storage after the checked history, and activates it. Does nothing when a run before
   * this one did it, or when there is no journal to go on with.
   */
  async activate(onOpened: () => void | Promise<void> = () => {}): Promise<void> {
    if (this.#pinned.kind === 'none') return;
    const { root } = this.#pinned;
    const theirs = await this.#rootOf(this.#options.to);
    if (theirs.kind === 'root' && (await this.#isActivated(theirs.root, root))) return;
    const opening = this.#openingAfter(root);
    const bytes = recordBytes(opening);
    await this.#create(entryKey(opening.epoch, opening.seq), bytes);
    await onOpened();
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
  }

  /** A root this move wrote before: it opens an epoch right after the old storage's tip, and nothing came after. */
  async #isActivated(theirs: RootRecord, ours: RootRecord): Promise<boolean> {
    if (theirs.previous !== ours.epoch || theirs.opening.seq !== ours.tip.seq + 1) return false;
    if (theirs.tip.seq !== theirs.opening.seq) return false;
    return (await this.#previousLink(theirs)) === ours.tip.entry;
  }

  /** The digest the opening a root names goes on after; null when that opening cannot be read as one. */
  async #previousLink({ epoch, opening }: RootRecord): Promise<Digest | null> {
    const key = entryKey(epoch, opening.seq);
    const found = classify(
      await this.#read(this.#options.to, key),
      key,
      entryCheck(this.#options.scope, epoch, opening.seq),
    );
    return found.kind === 'valid' && found.digest === opening.entry ? found.value.prev : null;
  }

  /**
   * The new storage's own root may name an entry of the chain (the copy the site left earlier), or an epoch opened after
   * one that holds nothing (a move that was cancelled after its activation).
   */
  async #requireOnChain(theirs: RootRecord): Promise<void> {
    const link = this.#links[theirs.tip.seq];
    if (link?.epoch === theirs.epoch && link.digest === theirs.tip.entry) return;
    if (theirs.tip.seq === theirs.opening.seq) {
      const before = await this.#previousLink(theirs);
      if (before !== null && before === this.#links[theirs.opening.seq - 1]?.digest) return;
    }
    throw diverged(`${EPOCH_KEY} of the new storage names entry ${theirs.tip.seq}, which this journal does not hold`);
  }

  /** The walk and replay of the pinned root's history over the new storage. */
  async #walk({ read }: Extract<Pinned, { kind: 'root' }>): Promise<void> {
    const { to, scope, clock } = this.#options;
    const root = { ...read, contentType: null };
    const get: Store['get'] = async (key, options) => (key === EPOCH_KEY ? root : to.get(key, options));
    const store: Store = { ...to, get };
    const context: ReadContext = { store, scope, clock, limiter: new Limiter(READS_IN_FLIGHT), state: this.#state };
    const deadline = clock.now() + WALK_MS;
    const committed = (entry: CatalogEntry, replay: Replay) => {
      this.#links[entry.seq] = { epoch: entry.epoch, digest: replay.last! };
    };
    await this.#judged(() =>
      this.#state.observing({ committed, read: () => {} }, async () => {
        const seen = await observeRoot(context, deadline);
        if (seen.kind === 'root') await syncTo(context, seen.root, deadline);
      }),
    );
  }

  /** Runs a reader's step; what it finds wrong is a history that is not this one. */
  async #judged<T>(step: () => Promise<T>): Promise<T> {
    try {
      return await step();
    } catch (error) {
      if (!(error instanceof Halt)) throw error;
      throw error.kind === 'unknown' ? unavailable(error.message) : diverged(error.message);
    }
  }

  /** The opening after the replayed state, judged as every entry is before it is written. */
  #openingAfter(root: RootRecord): CatalogEntry {
    const replay = this.#state.replayed;
    if (replay === null || replay.last !== root.tip.entry) throw diverged('the history was not checked to its tip');
    if (root.tip.seq >= MAX_SEQ || root.generation >= MAX_GENERATION) {
      throw new JournalReopenError('full', 'the journal has no sequence or generation left');
    }
    const at = replay.judgedAt(requestTime(this.#options.now()));
    const { seq, entry } = root.tip;
    const changes: CatalogChange[] = [{ op: 'epoch.open', previous: root.epoch, last_seq: seq, last_entry: entry }];
    const request = { id: newRequestId(at), at, by: this.#options.by, payload: digestRecord(changes) };
    const epoch = newEpochId();
    const opening = { scope: root.scope, epoch, seq: seq + 1, prev: entry, request, job: null, changes };
    const made: CatalogEntry = { schema: 'catalog-entry/1', ...opening };
    checkEntryShape(made);
    replay.judge(made);
    return made;
  }

  /** The root a storage holds: supported, or none. Damage and a state this engine does not know stop the move. */
  async #rootOf(store: Store): Promise<Pinned> {
    const read = await this.#read(store, EPOCH_KEY);
    if (read.status === 'missing') return { kind: 'none' };
    const found = classify<RootClass>(read, EPOCH_KEY, rootRecord(this.#options.scope));
    if (found.kind !== 'valid') throw diverged(`${EPOCH_KEY} cannot be read as a root`);
    if (found.value.kind !== 'supported') throw diverged(`${EPOCH_KEY}: ${found.value.reason}`);
    return { kind: 'root', read, root: found.value.root };
  }

  /** One read, sent again while the storage does not answer. */
  async #read(store: Store, key: string): Promise<Extract<GetOutcome, { status: 'ok' | 'missing' }>> {
    return this.#retried(async (deadline) => {
      const got = await getWithin(store, this.#options.clock, deadline, key);
      if (got.status === 'ok' || got.status === 'missing') return got;
      if (got.status === 'unsupported' || got.status === 'integrity') throw diverged(`${key}: ${String(got.error)}`);
      return null;
    }, key);
  }

  /** A create-only write of a key of the journal in the new storage: equal bytes there count as written. */
  async #create(key: string, bytes: Buffer): Promise<void> {
    const { to, clock } = this.#options;
    await this.#retried(async (deadline) => {
      const written: CreateOutcome = await createWithin(to, clock, deadline, key, bytes);
      if (written.status === 'created') return true;
      const there = await getWithin(to, clock, deadline, key);
      if (there.status !== 'ok') return null;
      if (there.body.equals(bytes)) return true;
      throw diverged(`${key} of the new storage holds other bytes`);
    }, key);
  }

  /**
   * Writes the root over the one read right before. A write of an earlier life of this storage that lands meanwhile
   * makes it lose, and it is written over that one: after the fence nobody else writes here.
   */
  async #replaceRoot(root: RootRecord): Promise<void> {
    const { to, clock } = this.#options;
    const bytes = recordBytes(root);
    await this.#retried(async (deadline) => {
      const there = await getWithin(to, clock, deadline, EPOCH_KEY);
      if (there.status === 'ok' && there.body.equals(bytes)) return true;
      if (there.status === 'missing') {
        const created = await createWithin(to, clock, deadline, EPOCH_KEY, bytes);
        return created.status === 'created' ? true : null;
      }
      if (there.status !== 'ok') return null;
      const written = await swapWithin(to, clock, deadline, EPOCH_KEY, bytes, there.token);
      return written.status === 'ok' ? true : null;
    }, EPOCH_KEY);
  }

  /** Runs `attempt` until it answers, a few times with a pause between; null: not yet. */
  async #retried<T>(attempt: (deadline: number) => Promise<T | null>, what: string): Promise<T> {
    for (let tried = 1; tried <= TRIES; tried += 1) {
      const answer = await attempt(this.#options.clock.now() + CALL_MS);
      if (answer !== null) return answer;
      if (tried < TRIES) await new Promise((resolve) => setTimeout(resolve, PAUSE_MS * tried));
    }
    throw unavailable(`${what}: the storage did not answer`);
  }

  /**
   * Keeps what reached the old storage beyond the history the new one goes on from: every entry of the epoch the new
   * root closed, above the last one its opening names. `keysBelow` lists the old storage's keys below a prefix. Answers
   * the keys it kept.
   */
  async quarantineLate(keysBelow: (prefix: string) => Promise<string[]>): Promise<string[]> {
    const { from, to } = this.#options;
    const [ours, theirs] = [await this.#rootOf(from), await this.#rootOf(to)];
    if (ours.kind === 'none' || theirs.kind === 'none' || theirs.root.previous !== ours.root.epoch) return [];
    const closed = ours.root.epoch;
    const last = entryKey(closed, theirs.root.opening.seq - 1);
    const late = (await keysBelow(last.slice(0, last.lastIndexOf('/') + 1))).filter((key) => key > last);
    for (const key of late) {
      const read = await this.#read(from, key);
      if (read.status === 'ok') await this.#create(quarantineKey(key, digestBytes(read.body)), read.body);
    }
    return late;
  }
}
