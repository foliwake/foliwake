// Reading a catalog journal into the process state of one scope (docs/contracts/media-catalog.md §2.2–§2.3, §5):
// the root, judged cold or against the last root this process accepted; the replayed state brought to its tip, by a
// two-phase catch-up or a cold replay from entry 1; and what a store without a root holds (no journal yet, or a
// bootstrap that stopped before its founding root). Every finding that stops a step is a Halt (halt.ts).
import type { Digest } from '../../shared/canonical.js';
import type { Store } from '../../store/types.js';
import { CatalogIntegrityError } from '../rules/values.js';
import type { Clock } from './clock.js';
import { evidence, storeUnsupported, unknownRead, Halt } from './halt.js';
import { getWithin } from './io.js';
import { EPOCH_KEY, GENESIS_KEY, entryKey } from './keys.js';
import { Replay } from './replay.js';
import { type RootClass, classifyRoot, genesisProblem, lineageOf, rootInconsistency } from './root.js';
import type { Limiter, ObservedRoot, ScopeState } from './scope.js';
import { type Checked, type Classified, classify } from './stored.js';
import type { CatalogEntry, CatalogScope, GenesisRecord, RootRecord } from './types.js';
import { type ChainEntry, type WalkContext, readEntry, readRange, walkChain } from './walk.js';

export interface ReadContext {
  store: Store;
  scope: CatalogScope;
  clock: Clock;
  limiter: Limiter;
  state: ScopeState;
}

/** What a store without a root holds: nothing yet, or genesis and its opening without the founding root. */
export type Absent =
  | { kind: 'uninitialized'; bootstrap: 'none' }
  | { kind: 'uninitialized'; bootstrap: 'incomplete'; genesis: GenesisRecord; opening: ChainEntry }
  | { kind: 'present'; root: ObservedRoot };

/** A read of the root: a root this process may use, or none. */
export type RootSeen = { kind: 'root'; root: ObservedRoot } | { kind: 'missing' };

const walkContext = (context: ReadContext, deadline: number): WalkContext => ({ ...context, deadline });

/** Stops a read the store did not answer, or answered against its capabilities. */
function requireAnswered<T>(found: Classified<T>): Exclude<Classified<T>, { kind: 'unknown' | 'unsupported' }> {
  if (found.kind === 'unknown') throw unknownRead(found.reason);
  if (found.kind === 'unsupported') throw storeUnsupported(found.reason);
  return found;
}

/** Reads and classifies the root (contract §2.2). */
export async function readRoot(context: ReadContext, deadline: number): Promise<Classified<RootClass>> {
  const outcome = await getWithin(context.store, context.clock, deadline, EPOCH_KEY);
  return classify(outcome, EPOCH_KEY, (record) => ({ ok: classifyRoot(record, context.scope) }));
}

/**
 * The observation validator (contract §5): a supported, consistent root is accepted warm when it continues the last
 * root this process accepted, and is stored before the next store call; a cold one is returned unaccepted, until its
 * chain is authenticated. Missing is returned as such; the caller judges it by the table of what a store without a
 * root holds.
 */
export function judgeRoot(context: ReadContext, found: Classified<RootClass>): RootSeen {
  const read = requireAnswered(found);
  if (read.kind === 'missing') return { kind: 'missing' };
  if (read.kind === 'damaged') throw evidence(read.reason);
  const classified = read.value;
  if (classified.kind === 'unsupported') throw new Halt('root-unsupported', `${EPOCH_KEY}: ${classified.reason}`);
  if (classified.kind === 'damaged') throw evidence(`${EPOCH_KEY}: ${classified.reason}`);
  const inconsistency = rootInconsistency(classified.root);
  if (inconsistency !== null) throw evidence(`${EPOCH_KEY}: ${inconsistency}`);
  const next: ObservedRoot = { root: classified.root, bytes: read.bytes, token: read.token };
  const seen = context.state.observed;
  if (seen !== null) requireLineage(context, seen, next);
  return { kind: 'root', root: next };
}

function requireLineage(context: ReadContext, seen: ObservedRoot, next: ObservedRoot): void {
  const lineage = lineageOf(seen, next);
  if (lineage.kind === 'changed') {
    throw new Halt('root-changed', `${EPOCH_KEY} names ${next.root.epoch}; this process read ${seen.root.epoch}`);
  }
  if (lineage.kind === 'broken') throw evidence(`${EPOCH_KEY}: ${lineage.reason}`);
  context.state.observed = next;
}

/** Reads the root and judges it. */
export async function observeRoot(context: ReadContext, deadline: number): Promise<RootSeen> {
  return judgeRoot(context, await readRoot(context, deadline));
}

/** The entry read at `seq` of a catch-up: valid, and the next link of the chain from `previous`. */
function suffixEntry(found: Classified<CatalogEntry>, root: RootRecord, seq: number, previous: Digest | null) {
  const read = requireAnswered(found);
  const key = entryKey(root.epoch, seq);
  if (read.kind === 'missing') throw evidence(`${key}, below the tip of ${EPOCH_KEY}, is missing`);
  if (read.kind === 'damaged') throw evidence(read.reason);
  if (read.value.prev !== previous) throw evidence(`${key}: prev is not the entry before it`);
  if (seq === root.tip.seq && read.digest !== root.tip.entry) throw evidence(`${key} is not the tip the root names`);
  return { entry: read.value, digest: read.digest };
}

/** The entries of the current epoch after the replayed state, through the root's tip, read and authenticated. */
async function authenticatedSuffix(context: ReadContext, replay: Replay, root: RootRecord, deadline: number) {
  const seqs: number[] = [];
  for (let seq = replay.seq + 1; seq <= root.tip.seq; seq += 1) seqs.push(seq);
  const { reads, stop } = readRange(walkContext(context, deadline), root.epoch, seqs);
  const suffix: ChainEntry[] = [];
  let previous = replay.last;
  try {
    for (const [index, seq] of seqs.entries()) {
      const entry = suffixEntry(await reads[index]!, root, seq, previous);
      suffix.push(entry);
      previous = entry.digest;
    }
  } finally {
    stop();
  }
  return suffix;
}

/** Applies authenticated entries; an entry replay refuses is evidence, and any failure drops the state. */
function applyAll(context: ReadContext, entries: readonly ChainEntry[]): void {
  try {
    for (const { entry, digest } of entries) context.state.apply(entry, digest);
  } catch (error) {
    if (error instanceof CatalogIntegrityError) throw evidence(error.message);
    throw error;
  }
}

/** Catch-up in two phases (contract §5): the whole suffix is authenticated before any of it is applied. */
async function catchUp(context: ReadContext, replay: Replay, root: RootRecord, deadline: number): Promise<void> {
  const suffix = await authenticatedSuffix(context, replay, root, deadline);
  applyAll(context, suffix);
}

/** Genesis, once per process: it must name entry 1 of the walked chain (contract §2.2). */
async function requireGenesis(context: ReadContext, first: ChainEntry, deadline: number): Promise<void> {
  if (context.state.genesisChecked) return;
  const outcome = await getWithin(context.store, context.clock, deadline, GENESIS_KEY);
  const read = requireAnswered(classify(outcome, GENESIS_KEY, genesisCheck(context.scope)));
  if (read.kind === 'missing') throw evidence(`${GENESIS_KEY} is missing beside a root`);
  if (read.kind === 'damaged') throw evidence(read.reason);
  const genesis = read.value;
  if (genesis.epoch !== first.entry.epoch || genesis.opening !== first.digest) {
    throw evidence(`${GENESIS_KEY} does not name entry 1 of the chain`);
  }
  context.state.genesisChecked = true;
}

/** Genesis as the classifier checks it. */
export function genesisCheck(scope: CatalogScope) {
  return (record: unknown): Checked<GenesisRecord> => {
    const problem = genesisProblem(record, scope);
    return problem === null ? { ok: record as GenesisRecord } : { problem };
  };
}

/** A replay of `chain` from entry 1; an entry replay refuses is evidence. */
function replayOf(scope: CatalogScope, chain: readonly ChainEntry[]): Replay {
  const replay = new Replay(scope);
  try {
    for (const { entry, digest } of chain) replay.apply(entry, digest);
  } catch (error) {
    if (error instanceof CatalogIntegrityError) throw evidence(error.message);
    throw error;
  }
  return replay;
}

/**
 * A cold replay (contract §2.3): the walk authenticates the chain, the root becomes the accepted one, genesis is
 * checked, and the chain is applied from entry 1.
 */
async function coldReplay(context: ReadContext, seen: ObservedRoot, deadline: number): Promise<void> {
  const chain = await walkChain(walkContext(context, deadline), seen.root);
  context.state.observed = seen;
  await requireGenesis(context, chain[0]!, deadline);
  const replay = replayOf(context.scope, chain);
  const current = chain.filter(({ entry }) => entry.epoch === seen.root.epoch);
  context.state.install(
    replay,
    current.map(({ entry, digest }) => ({ seq: entry.seq, digest })),
  );
}

/**
 * Brings the replayed state to the tip of `seen` (contract §5): nothing to do at the tip; a catch-up from a state of
 * the same epoch behind it; a cold replay with no state, or one of another epoch. A state ahead of the root, or at
 * its tip with another digest, is evidence.
 */
export async function syncTo(context: ReadContext, seen: ObservedRoot, deadline: number): Promise<Replay> {
  const { root } = seen;
  const replay = context.state.replayed;
  if (replay === null || replay.epoch !== root.epoch) {
    await coldReplay(context, seen, deadline);
    return context.state.replayed!;
  }
  if (replay.seq > root.tip.seq) throw evidence(`${EPOCH_KEY} names tip ${root.tip.seq}; entry ${replay.seq} was read`);
  if (replay.seq === root.tip.seq) {
    if (replay.last !== root.tip.entry) throw evidence(`${EPOCH_KEY} names another entry at its tip than was read`);
    return replay;
  }
  await catchUp(context, replay, root, deadline);
  return context.state.replayed!;
}

/** Reads the root again, after a missing root and another key found present (contract §2.3, "after confirmation"). */
async function confirmMissing(context: ReadContext, deadline: number): Promise<RootSeen> {
  return observeRoot(context, deadline);
}

/**
 * The opening genesis names, checked in context: valid, with genesis's digest, and an entry 1 that replay on the
 * empty state accepts (a fresh, admissible opening of genesis's epoch). Anything else is evidence.
 */
export async function namedOpening(context: ReadContext, genesis: GenesisRecord, deadline: number) {
  const found = requireAnswered(await readEntry(walkContext(context, deadline), genesis.epoch, 1));
  if (found.kind === 'missing') throw evidence(`${entryKey(genesis.epoch, 1)}, which genesis names, is missing`);
  if (found.kind === 'damaged') throw evidence(found.reason);
  if (found.digest !== genesis.opening) throw evidence(`${entryKey(genesis.epoch, 1)} is not the entry genesis names`);
  const opening: ChainEntry = { entry: found.value, digest: found.digest };
  replayOf(context.scope, [opening]);
  return opening;
}

/** Reads genesis: missing, or valid; damage is evidence. */
async function readGenesis(context: ReadContext, deadline: number): Promise<GenesisRecord | null> {
  const outcome = await getWithin(context.store, context.clock, deadline, GENESIS_KEY);
  const read = requireAnswered(classify(outcome, GENESIS_KEY, genesisCheck(context.scope)));
  if (read.kind === 'damaged') throw evidence(read.reason);
  return read.kind === 'missing' ? null : read.value;
}

/** The resume guard: a store whose entry 2 exists already had a root, which is gone unless the root is back now. */
async function resumeGuard(context: ReadContext, genesis: GenesisRecord, deadline: number): Promise<RootSeen | null> {
  const second = requireAnswered(await readEntry(walkContext(context, deadline), genesis.epoch, 2));
  if (second.kind === 'missing') return null;
  const again = await confirmMissing(context, deadline);
  if (again.kind === 'missing') throw evidence(`${entryKey(genesis.epoch, 2)} exists, but ${EPOCH_KEY} is missing`);
  return again;
}

/**
 * What a store holds whose root a read found missing (contract §2.3, one table for every path): evidence when this
 * process accepted a root before; no journal; a root that is there after all; or genesis whose opening is valid in
 * context, without the founding root (incomplete bootstrap). Read-only: it never writes.
 */
export async function observeAbsent(context: ReadContext, deadline: number): Promise<Absent> {
  if (context.state.observed !== null) throw evidence(`${EPOCH_KEY} is missing; this process read one before`);
  const genesis = await readGenesis(context, deadline);
  if (genesis === null) return { kind: 'uninitialized', bootstrap: 'none' };
  const again = await confirmMissing(context, deadline);
  if (again.kind === 'root') return { kind: 'present', root: again.root };
  const opening = await namedOpening(context, genesis, deadline);
  const resumed = await resumeGuard(context, genesis, deadline);
  if (resumed?.kind === 'root') return { kind: 'present', root: resumed.root };
  return { kind: 'uninitialized', bootstrap: 'incomplete', genesis, opening };
}

/** The empty state of a scope, as a read of a store without a journal gives it. */
export const emptyReplay = (scope: CatalogScope): Replay => new Replay(scope);
