// The catalog of one scope in one process (docs/contracts/media-catalog.md, contract A): reads, statuses and commits,
// each run in the catalog's queue over one process state. All state is in the store; a process holds a cache of its
// replay, so any number of processes, on any number of machines, may serve one catalog. Each terminal policy is here:
// a read, a status and readiness answer an unknown read with STORE_UNAVAILABLE; a commit's answers carry `submitted`.
import type { Digest } from '../../shared/canonical.js';
import type { Store } from '../../store/types.js';
import { CatalogError } from '../errors.js';
import { isDigest, scopeKind, timeOfRequestId } from '../rules/values.js';
import { type CommitRequest, admit } from './admission.js';
import type { CommitAnswer, CommitHooks } from './answers.js';
import { type Budgets, type Clock, DEFAULT_BUDGETS, commitDeadlines, monotonicClock } from './clock.js';
import { Invocation } from './commit.js';
import { Halt, latchedError, unavailableError } from './halt.js';
import type { CommitPhase } from './ordinary.js';
import { Queue } from './queue.js';
import { type ReadContext, observeAbsent, observeRoot, stateAfterEntry, syncTo } from './reader.js';
import { Replay } from './replay.js';
import { CatalogProcess, type ScopeShare } from './process.js';
import { Limiter, type ObservedRoot, ScopeState } from './scope.js';
import { type RequestStatus, type RootSummary, statusAt, summaryOf } from './status.js';
import type { CatalogItem, CatalogScope, CatalogState } from './types.js';

/** How many reads of one scope run at once, on every path. */
const READS_IN_FLIGHT = 16;

/** What a read gives: a copy of the state at the root it read, or the empty state of a store without a journal. */
export interface CatalogRead {
  state: CatalogState;
  /** The root the state is at; null when the store has no root (no journal, or a bootstrap not yet finished). */
  root: RootSummary | null;
}

export interface CatalogOptions {
  store: Store;
  scope: CatalogScope;
  /** The server's clock, for admission only (replay reads none). */
  now?: () => Date;
  /** Time budgets and retry bounds; each defaults to the contract's value. */
  budgets?: Partial<Budgets>;
  /** Runs before the first write of a store that holds no catalog yet; a failure stops the commit unwritten. */
  founding?: () => void;
}

export interface Catalog {
  /** `withinMs`: the longest the call may take, its wait for a turn included; one whose turn comes later is refused. */
  read(withinMs?: number): Promise<CatalogRead>;
  /** `hooks`: the caller's decision on the state its entry would follow, and what the entry left. */
  commit(request: CommitRequest, hooks?: CommitHooks): Promise<CommitAnswer>;
  /** `payload` null: whatever payload the id was sent with. */
  status(id: string, payload: Digest | null): Promise<RequestStatus>;
  /** The item with this id as entry `seq` left it, replayed from the store; null when it had none then. */
  itemAfter(id: string, seq: number): Promise<CatalogItem | null>;
}

/**
 * What a test or a measurement may give a catalog beside its options: a clock; the process it belongs to (one of
 * `newCatalogProcess`, to stand for another process); a prepared state, which makes the catalog a process of its
 * own; the batch size of older epochs; and a listener for the work a commit begins, with its deadline.
 */
export interface CatalogInternals {
  clock?: Clock;
  process?: CatalogProcess;
  state?: ScopeState;
  olderBatch?: number;
  onPhase?: (phase: CommitPhase, endsAt: number) => void;
}

/** The catalogs of this process: one share of state, queue and read limit per place in a store and scope. */
const THIS_PROCESS = new CatalogProcess(READS_IN_FLIGHT);

/** A process of its own, as a test or a measurement stands for one; `readsInFlight` per scope. */
export const newCatalogProcess = (readsInFlight = READS_IN_FLIGHT): CatalogProcess => new CatalogProcess(readsInFlight);

/** The share a catalog uses: its process's, or one of its own around a prepared state. */
function shareFor(store: Store, scope: CatalogScope, internals: CatalogInternals): ScopeShare {
  if (internals.state === undefined) return (internals.process ?? THIS_PROCESS).shareOf(store, scope);
  return { state: internals.state, limiter: new Limiter(READS_IN_FLIGHT), queue: new Queue() };
}

interface Context extends ReadContext {
  budgets: Budgets;
  now: () => Date;
  queue: Queue;
  founding: (() => void) | undefined;
  onPhase: CatalogInternals['onPhase'];
}

/** A checked copy of a scope: the caller's object is never kept, so changing it later changes nothing here. */
function ownScope(scope: CatalogScope): CatalogScope {
  if (scopeKind(scope) === null) {
    const message = 'A catalog scope is {org, site} or {org, library: true}, with no other field.';
    throw new CatalogError('CATALOG_SCOPE_INVALID', message);
  }
  return structuredClone(scope);
}

/** The budgets, each a finite number of at least its floor; the reserve is shorter than the commit budget. */
function ownBudgets(given: Partial<Budgets> = {}): Budgets {
  const budgets = { ...DEFAULT_BUDGETS, ...given };
  for (const [name, value] of Object.entries(budgets)) {
    const floor = name === 'lostRounds' ? 1 : 0;
    if (!Number.isFinite(value) || value < floor) {
      throw new CatalogError('CATALOG_OPTIONS_INVALID', `budgets.${name} is a finite number of at least ${floor}.`);
    }
  }
  if (budgets.reserveMs >= budgets.commitMs) {
    throw new CatalogError('CATALOG_OPTIONS_INVALID', 'budgets.reserveMs is shorter than budgets.commitMs.');
  }
  return budgets;
}

/** The answer of a read, a status or readiness to what stopped it: a latch, or STORE_UNAVAILABLE. */
function readFailure(state: ScopeState, error: unknown): unknown {
  if (!(error instanceof Halt)) return error;
  if (error.kind === 'unknown') return unavailableError(error);
  state.latch ??= latchedError(error);
  return state.latch;
}

/** The answer of a commit to what stopped it, with what this call may itself have submitted. */
function commitFailure(state: ScopeState, error: unknown, submitted: false | 'maybe'): unknown {
  if (error instanceof Halt) {
    const failure = readFailure(state, error) as CatalogError;
    return failure.withDetails({ submitted });
  }
  if (!(error instanceof CatalogError)) return error;
  if (error.code === 'CATALOG_REQUEST_REUSED' || 'submitted' in error.details) return error;
  return error.withDetails({ submitted });
}

function requireUnlatched(state: ScopeState): void {
  if (state.latch !== null) throw state.latch;
}

/** The root the store holds now, through the table of a store without one; null for no root. */
async function currentRoot(context: Context, deadline: number) {
  const seen = await observeRoot(context, deadline);
  if (seen.kind === 'root') return { root: seen.root, absent: null };
  const absent = await observeAbsent(context, deadline);
  if (absent.kind === 'present') return { root: absent.root, absent: null };
  return { root: null as ObservedRoot | null, absent };
}

async function readState(context: Context, until: number): Promise<CatalogRead> {
  requireUnlatched(context.state);
  const deadline = Math.min(until, context.clock.now() + context.budgets.readinessMs);
  try {
    const { root } = await currentRoot(context, deadline);
    if (root === null) return { state: new Replay(context.scope).toState(), root: null };
    const replay = await syncTo(context, root, deadline);
    return { state: replay.toState(), root: summaryOf(root.root) };
  } catch (error) {
    throw readFailure(context.state, error);
  }
}

const readExpired = () =>
  new CatalogError('CATALOG_BUSY', 'The read waited for its turn until its deadline and did not run.');

/** A read by its turn in the queue; with `withinMs`, under one deadline from the moment it was asked for. */
function readInTurn(context: Context, withinMs?: number): Promise<CatalogRead> {
  if (withinMs === undefined) return context.queue.run(() => readState(context, Infinity));
  const at = context.clock.now() + withinMs;
  return context.queue.run(() => readState(context, at), { at, clock: context.clock, answer: readExpired });
}

function requireStatusRequest(id: unknown, payload: unknown): void {
  if (timeOfRequestId(id) === null) throw new CatalogError('CATALOG_REQUEST_INVALID', 'That is no request id.');
  if (payload !== null && !isDigest(payload))
    throw new CatalogError('CATALOG_REQUEST_INVALID', 'The payload is not a sha256 digest.');
}

async function statusOf(context: Context, id: string, payload: Digest | null): Promise<RequestStatus> {
  requireUnlatched(context.state);
  const deadline = context.clock.now() + context.budgets.readinessMs;
  try {
    const { root, absent } = await currentRoot(context, deadline);
    if (root === null) return { status: 'uninitialized', bootstrap: absent!.bootstrap };
    const replay = await syncTo(context, root, deadline);
    return await statusAt(context, replay, root.root, { id, payload }, deadline);
  } catch (error) {
    throw readFailure(context.state, error);
  }
}

async function itemAfter(context: Context, id: string, seq: number): Promise<CatalogItem | null> {
  requireUnlatched(context.state);
  const deadline = context.clock.now() + context.budgets.readinessMs;
  try {
    const { root } = await currentRoot(context, deadline);
    if (root === null) return null;
    const now = await syncTo(context, root, deadline);
    const then = now.seq === seq ? now : await stateAfterEntry(context, root, seq, deadline);
    return then.item(id) ?? null;
  } catch (error) {
    throw readFailure(context.state, error);
  }
}

/**
 * Readiness: a cold replay before a commit's own work, with a budget of its own; it runs inside the commit's call,
 * so what it applies reaches the call's ledger. Its failures keep their class; an unknown read is STORE_UNAVAILABLE.
 * A store without a root has nothing to replay: the commit's bootstrap reads it. Returns the time it took, by which
 * the commit's deadlines move.
 */
async function readiness(context: Context): Promise<number> {
  if (context.state.replayed !== null) return 0;
  const started = context.clock.now();
  const deadline = started + context.budgets.readinessMs;
  context.onPhase?.('readiness', deadline);
  const seen = await observeRoot(context, deadline);
  if (seen.kind === 'root') await syncTo(context, seen.root, deadline);
  return context.clock.now() - started;
}

function expiredInQueue(): CatalogError {
  const message = 'The request waited for its turn until its deadline and did not run. Send it again.';
  return new CatalogError('CATALOG_BUSY', message, { submitted: false });
}

/** Admission (contract §3.3), whose failures say that this call wrote nothing. */
function admitted(context: Context, request: CommitRequest) {
  try {
    return admit(context.scope, request, context.now());
  } catch (error) {
    throw error instanceof CatalogError ? error.withDetails({ submitted: false }) : error;
  }
}

async function commitRequest(context: Context, request: CommitRequest, hooks?: CommitHooks): Promise<CommitAnswer> {
  const admission = admitted(context, request);
  if (context.state.latch !== null) throw context.state.latch.withDetails({ submitted: false });
  const deadlines = commitDeadlines(context.clock.now(), context.budgets);
  const expiry = { at: deadlines.ordinary, clock: context.clock, answer: expiredInQueue };
  return context.queue.run(async () => {
    if (context.state.latch !== null) throw context.state.latch.withDetails({ submitted: false });
    const invocation = new Invocation(context, deadlines, admission, hooks);
    try {
      return await invocation.run(() => readiness(context));
    } catch (error) {
      throw commitFailure(context.state, error, invocation.attempts.submitted());
    }
  }, expiry);
}

/** The catalog of `scope` in `store`. */
export function openCatalog(options: CatalogOptions, internals: CatalogInternals = {}): Catalog {
  const { store, now = () => new Date(), founding } = options;
  const scope = ownScope(options.scope);
  const budgets = ownBudgets(options.budgets);
  const share = shareFor(store, scope, internals);
  const clock = internals.clock ?? monotonicClock;
  const { olderBatch, onPhase } = internals;
  const context: Context = { store, scope, clock, budgets, now, founding, ...share, olderBatch, onPhase };
  return {
    read: (withinMs) => readInTurn(context, withinMs),
    commit: (request, hooks) => commitRequest(context, request, hooks),
    status: async (id, payload) => {
      requireStatusRequest(id, payload);
      return context.queue.run(() => statusOf(context, id, payload));
    },
    itemAfter: (id, seq) => context.queue.run(() => itemAfter(context, id, seq)),
  };
}
