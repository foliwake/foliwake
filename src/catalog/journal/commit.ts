// Committing a request to the catalog journal (docs/contracts/media-catalog.md §3.1, §3.4). A writer reads the root,
// brings its state to the tip, builds the candidate at `tip + 1`, creates it, and commits it by the conditional write
// of the root that moves the tip by one. A candidate another writer left at `tip + 1` is adopted after full contextual
// replay. The caller is answered only from the replayed journal: the first record of its request id, looked up after
// every root write that succeeded and after every catch-up. Each store answer maps to one action of the dispatcher:
// an answer, the same operation again, the round again, the final reconciliation, or a halt.
import { type Digest, digestBytes } from '../../shared/canonical.js';
import { CatalogError } from '../errors.js';
import { CatalogIntegrityError } from '../rules/values.js';
import type { AdmittedRequest } from './admission.js';
import type { Attempts } from './attempts.js';
import { Ledger } from './ledger.js';
import { bootstrap } from './bootstrap.js';
import { type Candidate, adoptionProblem, buildCandidate, carriesRequest } from './candidate.js';
import type { CommitDeadlines } from './clock.js';
import { Halt, evidence, latchedError, storeUnsupported, unknownRead } from './halt.js';
import { createWithin, swapWithin } from './io.js';
import { EPOCH_KEY, MAX_GENERATION, MAX_SEQ, entryKey } from './keys.js';
import { type CommitContext, Ordinary, Reconcile, RetryRound } from './ordinary.js';
import {
  type RootSeen,
  judgeRoot,
  observeRoot,
  readRoot,
  requireConsistentValidator,
  requireValidatorMoved,
  syncTo,
} from './reader.js';
import { reconcile } from './reconcile.js';
import { refusal } from './refusals.js';
import type { Replay } from './replay.js';
import { type RootClass, nextRoot } from './root.js';
import type { ObservedRoot } from './scope.js';
import { type Classified, entryCheck, recordBytes } from './stored.js';
import type { CatalogEntry, CatalogItem, RootRecord } from './types.js';
import type { CommitAnswer, CommitHooks } from './answers.js';

export type { CommitAnswer } from './answers.js';

/** Preflight: the request judged on `replay` as its next entry; one that would be void is refused unwritten. */
function preflight(replay: Replay, entry: CatalogEntry): void {
  let outcome;
  try {
    outcome = replay.judge(entry).outcome;
  } catch (error) {
    if (error instanceof CatalogIntegrityError) throw new CatalogError('CATALOG_REQUEST_INVALID', error.message);
    throw error;
  }
  if (outcome.result === 'void') throw refusal(entry, outcome);
}

/** The items `entry` changed, as they are on `replay`, the state right after it. */
function changedItems(entry: CatalogEntry, replay: Replay): CatalogItem[] {
  const ids = new Set(entry.changes.flatMap((change) => ('item' in change ? [change.item] : [])));
  return [...ids].flatMap((id) => replay.item(id) ?? []);
}

/** A journal at its last sequence or generation takes no more commits; nothing is written. */
function requireRoom(root: RootRecord): void {
  if (root.tip.seq < MAX_SEQ && root.generation < MAX_GENERATION) return;
  const details = { tip: root.tip.seq, generation: root.generation };
  throw new CatalogError('CATALOG_JOURNAL_FULL', 'The catalog journal has no sequence or generation left.', details);
}

/**
 * Whether the root read after a root write without an answer is still the one the write was decided on, so that the
 * same write may be sent again. The read is judged as any root first (damage, an unsupported or changed root and a
 * broken lineage halt); a root that kept its token but not its bytes is a store that broke its validators.
 */
function unchangedRoot(context: CommitContext, found: Classified<RootClass>, seen: ObservedRoot): boolean {
  const now = judgeRoot(context, found);
  if (now.kind === 'missing') throw evidence(`${EPOCH_KEY} is missing after a write`);
  return now.root.token === seen.token;
}

/** One commit call, holding the scope's queue: its rounds, its attempts and its reconciliation. */
export class Invocation extends Ordinary {
  readonly ledger: Ledger;
  /**
   * Every root this call proposed, with the candidate it commits, for as long as the call runs. This is evidence, not
   * an attempt: a write that was refused for certain committed nothing itself, but another writer that adopted the same
   * candidate writes the same bytes.
   */
  readonly #proposed: { bytes: Buffer; candidate: Candidate }[] = [];
  /** The sequence of the state the caller decided on last: at another one, it decides again. */
  #decidedAt: number | null = null;

  constructor(
    context: CommitContext,
    deadlines: CommitDeadlines,
    readonly admitted: AdmittedRequest,
    private readonly hooks: CommitHooks = {},
  ) {
    super(context, deadlines);
    this.ledger = new Ledger(admitted, context.state.replayed);
  }

  get attempts(): Attempts {
    return this.ledger.attempts;
  }

  /**
   * The commit, `prelude` (readiness, returning the time it took) included: rounds until an answer, reconciling what
   * is unfinished at the deadline or the lost-round bound. The ledger hears every committed entry applied meanwhile,
   * on every path, and every exit reads it (#exit).
   */
  run(prelude: () => Promise<number>): Promise<CommitAnswer> {
    const listener = {
      committed: (entry: CatalogEntry, replay: Replay) => this.#committedEntry(entry, replay),
      read: (epoch: string, seq: number, digest: Digest) => this.ledger.read(epoch, seq, digest),
    };
    return this.context.state.observing(listener, async () => {
      try {
        this.shift(await prelude());
        return await this.#rounds();
      } catch (error) {
        return this.#exit(error);
      }
    });
  }

  /** An entry applied as committed: the ledger hears it, and the caller what its own entry left. */
  #committedEntry(entry: CatalogEntry, replay: Replay): void {
    const isKnown = this.ledger.established;
    this.ledger.committed(entry, replay);
    if (isKnown || !carriesRequest(entry, this.admitted)) return;
    if (replay.request(entry.request.id)?.result === 'applied') this.hooks.applied?.(changedItems(entry, replay));
  }

  async #rounds(): Promise<CommitAnswer> {
    this.context.onPhase?.('ordinary', this.deadline);
    let lost = 0;
    for (let retry = 0; ;) {
      try {
        const known = this.knownAnswer();
        if (known !== null) return known;
        const answer = await this.#round();
        if (answer !== null) return answer;
      } catch (error) {
        if (error instanceof Reconcile) return reconcile(this);
        if (!(error instanceof RetryRound)) throw error;
        if (error.lost && ++lost >= this.context.budgets.lostRounds) return reconcile(this);
        if (!(await this.#backoff(retry++))) return reconcile(this);
      }
    }
  }

  /**
   * The caller's first record, once this call or this process has authenticated it (the ledger): a committed fact,
   * answered before any other store call.
   */
  knownAnswer(): CommitAnswer | null {
    return this.ledger.answer();
  }

  /**
   * The one exit of a call that did not end with an answer (a busy reconciliation, a halt, a refusal, readiness): a
   * first record already established is the answer, as it comes first; a halt that latches still latches, also when
   * that answer is CATALOG_REQUEST_REUSED.
   */
  #exit(error: unknown): CommitAnswer {
    if (!this.ledger.established) throw error;
    if (error instanceof Halt && error.kind !== 'unknown') this.context.state.latch ??= latchedError(error);
    return this.knownAnswer()!;
  }

  async #backoff(attempt: number): Promise<boolean> {
    try {
      await this.pause(attempt);
      return true;
    } catch (error) {
      if (error instanceof Reconcile) return false;
      throw error;
    }
  }

  /**
   * Reads the root. One with the very bytes of a root this call proposed proves that its candidate is committed,
   * whoever wrote it and whatever its own write was answered (also when the deadline kept that write from being sent):
   * the entry is in hand and is applied here, in one step with the read, before a look at the deadline or another
   * store call could lose the answer. Any other root is caught up with from the store.
   */
  async observe(deadline: number): Promise<RootSeen> {
    const seen = await observeRoot(this.context, deadline);
    if (seen.kind === 'missing') return seen;
    const own = this.#proposed.find(({ bytes }) => bytes.equals(seen.root.bytes));
    if (own !== undefined) this.#applyOwn(own.candidate);
    return seen;
  }

  /** Applies a candidate of this call that is now committed, when the state is right before it. */
  #applyOwn({ entry, digest }: Candidate): void {
    const { state } = this.context;
    if (state.replayed?.epoch !== entry.epoch || state.replayed.last !== entry.prev) return;
    try {
      state.apply(entry, digest);
    } catch {
      // The state was dropped: the journal is replayed from the store.
    }
  }

  /** One round of the steps of contract §3.1; null when the round starts again at once (after a bootstrap). */
  async #round(): Promise<CommitAnswer | null> {
    const seen = await this.readOp(() => this.observe(this.deadline));
    if (seen.kind === 'missing') {
      await bootstrap(this, this.admitted, (afterOpening) => this.#preflightFirst(afterOpening));
      return null;
    }
    const replay = await this.readOp(() => syncTo(this.context, seen.root, this.deadline));
    const answer = this.knownAnswer();
    if (answer !== null) return answer;
    const { root } = seen.root;
    requireRoom(root);
    const entry = buildCandidate(replay, this.admitted);
    this.#judge(replay, entry);
    const candidate = await this.#putCandidate(replay, root, entry);
    return this.#commitRoot(seen.root, candidate);
  }

  /** Whether the request goes on, on the state at the tip: the caller's decision, then preflight. */
  #judge(replay: Replay, entry: CatalogEntry): void {
    if (this.hooks.decide !== undefined && this.#decidedAt !== replay.seq) {
      this.hooks.decide(replay.toState());
      this.#decidedAt = replay.seq;
    }
    preflight(replay, entry);
  }

  /** The same on the state after the opening of a journal not yet founded. */
  #preflightFirst(afterOpening: Replay): void {
    const entry = buildCandidate(afterOpening, this.admitted);
    // The opening is not committed before its root: a request of its id is answered by the round after the root.
    if (afterOpening.request(entry.request.id) !== undefined) return;
    this.#judge(afterOpening, entry);
  }

  /** Reads the entry at `tip + 1`, sending the read again while it is unknown. */
  #readCandidate(root: RootRecord): Promise<Classified<CatalogEntry>> {
    const seq = root.tip.seq + 1;
    const check = entryCheck(this.context.scope, root.epoch, seq);
    return this.readOp(() => this.read(entryKey(root.epoch, seq), check));
  }

  /** Step 7: the candidate, created at `tip + 1`; what holds the key after `exists` or a lost reply is adopted. */
  async #putCandidate(replay: Replay, root: RootRecord, entry: CatalogEntry): Promise<Candidate> {
    const key = entryKey(root.epoch, entry.seq);
    const bytes = recordBytes(entry);
    const mine: Candidate = { entry, digest: digestBytes(bytes), bytes };
    for (let resend = 0; ; resend += 1) {
      this.requireTime();
      const attempt = this.attempts.addCreate(root.epoch, entry.seq, mine.digest);
      const written = await createWithin(this.store, this.clock, this.deadline, key, bytes);
      if (written.status === 'created') return mine;
      if (written.status === 'exists') {
        this.attempts.drop(attempt);
        return this.#adopt(replay, root, mine, await this.#readCandidate(root));
      }
      if (written.status === 'unavailable') {
        this.attempts.drop(attempt);
        throw new RetryRound();
      }
      if (written.status === 'unsupported') throw storeUnsupported(`${key}: ${String(written.error)}`);
      if (written.status === 'integrity') throw evidence(`${key}: ${String(written.error)}`);
      const found = await this.#readCandidate(root);
      if (found.kind !== 'missing') return this.#adopt(replay, root, mine, found);
      if (resend >= this.context.budgets.retries) throw new RetryRound();
      await this.pause(resend);
    }
  }

  /** Adoption (contract §3.1): our own bytes, or another honest candidate of the tip; anything else is evidence. */
  #adopt(replay: Replay, root: RootRecord, mine: Candidate, found: Classified<CatalogEntry>): Candidate {
    const key = entryKey(root.epoch, mine.entry.seq);
    if (found.kind === 'missing') throw evidence(`${key} was answered as existing, but is missing`);
    if (found.kind !== 'valid') throw evidence(found.kind === 'damaged' ? found.reason : `${key} cannot be read`);
    if (found.bytes.equals(mine.bytes)) return mine;
    this.attempts.otherBytesAt(root.epoch, mine.entry.seq, found.digest);
    const problem = adoptionProblem(replay, root, found.value);
    if (problem !== null) throw evidence(`${key} holds a candidate that cannot be adopted: ${problem}`);
    return { entry: found.value, digest: found.digest, bytes: found.bytes };
  }

  /** Reads the root after a root write without an answer; unknown answers are read again. */
  #rereadRoot() {
    return this.readOp(async () => {
      const found = await readRoot(this.context, this.deadline);
      if (found.kind === 'unknown') throw unknownRead(found.reason);
      return found;
    });
  }

  /** Step 8: the conditional root write that commits `candidate` over the token of the root it was decided on. */
  async #commitRoot(seen: ObservedRoot, candidate: Candidate): Promise<CommitAnswer | null> {
    const next = nextRoot(seen.root, candidate.digest);
    const bytes = recordBytes(next);
    const ours = carriesRequest(candidate.entry, this.admitted);
    this.#proposed.push({ bytes, candidate });
    for (let attempt = 0; ; attempt += 1) {
      this.requireTime();
      const tracked = ours ? this.attempts.addRoot(next.epoch, next.tip.seq, candidate.digest) : null;
      const written = await swapWithin(this.store, this.clock, this.deadline, EPOCH_KEY, bytes, seen.token);
      if (written.status === 'ok') {
        requireValidatorMoved(seen, { token: written.token, bytes });
        return this.#committed({ root: next, bytes, token: written.token }, candidate);
      }
      if (written.status === 'precondition_failed' || written.status === 'unavailable') {
        this.attempts.drop(tracked);
        throw new RetryRound(written.status === 'precondition_failed');
      }
      if (written.status === 'missing') throw evidence(`${EPOCH_KEY} is missing under a conditional write`);
      if (written.status === 'unsupported') throw storeUnsupported(`${EPOCH_KEY}: ${String(written.error)}`);
      if (written.status === 'integrity') throw evidence(`${EPOCH_KEY}: ${String(written.error)}`);
      const found = await this.#rereadRoot();
      requireConsistentValidator(seen, found);
      if (found.kind === 'valid' && found.bytes.equals(bytes)) {
        return this.#committed({ root: next, bytes, token: found.token }, candidate);
      }
      if (!unchangedRoot(this.context, found, seen)) throw new RetryRound();
      if (attempt >= this.context.budgets.retries) throw new RetryRound();
      await this.pause(attempt);
    }
  }

  /**
   * Step 8 of contract §3.1, after every successful root write: the root is the accepted one, the committed entry is
   * applied, and the caller's id is looked up before any other store call. No record: the round starts again
   * (another request took the tip). A failure to apply drops the state; the next round replays it and answers from it.
   */
  #committed(observed: ObservedRoot, candidate: Candidate): CommitAnswer | null {
    const { state } = this.context;
    state.observed = observed;
    try {
      state.apply(candidate.entry, candidate.digest);
    } catch {
      throw new RetryRound();
    }
    const answer = this.knownAnswer();
    if (answer !== null) return answer;
    throw new RetryRound(true);
  }
}
