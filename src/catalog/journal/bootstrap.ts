// The first commit of a store without a root (docs/contracts/media-catalog.md §3.5): an opening at entry 1 of a new
// epoch, genesis naming it, then the founding root. Two writers that bootstrap at once each write an opening of an
// epoch of their own; one genesis is created, and every writer goes on with the identity genesis holds. A bootstrap
// that stopped before its founding root is resumed from genesis. It runs only inside a commit, for a request that
// preflight does not refuse on the empty state, and never writes the request's own entry.
import { digestRecord } from '../../shared/canonical.js';
import type { StoreToken } from '../../store/types.js';
import type { AdmittedRequest } from './admission.js';
import { evidence, storeUnsupported } from './halt.js';
import { newEpochId, newRequestId } from './ids.js';
import { createWithin } from './io.js';
import { EPOCH_KEY, GENESIS_KEY, entryKey } from './keys.js';
import { type Ordinary, RetryRound } from './ordinary.js';
import { genesisCheck, judgeRoot, namedOpening, observeAbsent, syncTo } from './reader.js';
import { Replay } from './replay.js';
import { GENESIS_SCHEMA, type RootClass, classifyRoot, foundingRoot } from './root.js';
import { type Checked, type Classified, entryCheck, recordBytes } from './stored.js';
import type { CatalogChange, CatalogEntry, CatalogScope, GenesisRecord } from './types.js';
import type { ChainEntry } from './walk.js';

/** Judges the caller's request on the state after an opening; throws its refusal when it would be void. */
export type Preflight = (afterOpening: Replay) => void;

/** The opening of a journal's first epoch: entry 1, by `by`, at `at`, with a fresh request id. */
export function firstOpening(scope: CatalogScope, epoch: string, at: string, by: string): CatalogEntry {
  const changes: CatalogChange[] = [{ op: 'epoch.open', previous: null, last_seq: 0, last_entry: null }];
  const request = { id: newRequestId(at), at, by, payload: digestRecord(changes) };
  return { schema: 'catalog-entry/1', scope, epoch, seq: 1, prev: null, request, job: null, changes };
}

/** The state after `opening`, which replay on the empty state must accept. */
function stateAfter(scope: CatalogScope, opening: CatalogEntry): Replay {
  const replay = new Replay(scope);
  replay.apply(opening);
  return replay;
}

/** How a create-only bootstrap write ended: written (by this call or with equal bytes), or other bytes are there. */
type Founded = { kind: 'created'; token: StoreToken } | { kind: 'other'; found: Classified<unknown> };

/** What an existing key of a bootstrap write holds: equal bytes count as written; missing is evidence. */
function existing(key: string, bytes: Buffer, found: Classified<unknown>): Founded {
  if (found.kind === 'missing') throw evidence(`${key} was answered as existing, but is missing`);
  if (found.kind === 'valid' && found.bytes.equals(bytes)) return { kind: 'created', token: found.token };
  return { kind: 'other', found };
}

/**
 * One create-only bootstrap write (contract §3.5): a lost reply is settled by reading the key, a missing key is
 * written again, an unavailable store is tried again; never more often than the retry bound.
 */
async function createFounding(
  ordinary: Ordinary,
  key: string,
  bytes: Buffer,
  check: (record: unknown) => Checked<unknown>,
): Promise<Founded> {
  for (let attempt = 0; ; attempt += 1) {
    ordinary.requireTime();
    const written = await createWithin(ordinary.store, ordinary.clock, ordinary.deadline, key, bytes);
    if (written.status === 'created') return { kind: 'created', token: written.token };
    if (written.status === 'unsupported') throw storeUnsupported(`${key}: ${String(written.error)}`);
    if (written.status === 'integrity') throw evidence(`${key}: ${String(written.error)}`);
    if (written.status !== 'unavailable') {
      const found = await ordinary.readOp(() => ordinary.read(key, check));
      if (written.status === 'exists' || found.kind !== 'missing') return existing(key, bytes, found);
    }
    if (attempt >= ordinary.context.budgets.retries) throw new RetryRound();
    await ordinary.pause(attempt);
  }
}

/** Step 1: a new epoch's opening, written create-only; other bytes under a new random epoch are evidence. */
async function createOpening(ordinary: Ordinary, opening: CatalogEntry): Promise<void> {
  const key = entryKey(opening.epoch, 1);
  const check = entryCheck(ordinary.context.scope, opening.epoch, 1);
  const written = await createFounding(ordinary, key, recordBytes(opening), check);
  if (written.kind === 'other') throw evidence(`${key}, the opening of a new epoch, holds other bytes`);
}

/** Step 2: genesis naming `opening`; when another writer created it first, its identity is the one that holds. */
async function createGenesis(ordinary: Ordinary, opening: CatalogEntry): Promise<GenesisRecord> {
  const { scope } = ordinary.context;
  const ours: GenesisRecord = { schema: GENESIS_SCHEMA, scope, epoch: opening.epoch, opening: digestRecord(opening) };
  const written = await createFounding(ordinary, GENESIS_KEY, recordBytes(ours), genesisCheck(scope));
  if (written.kind === 'created') return ours;
  if (written.found.kind !== 'valid') throw evidence(`${GENESIS_KEY} holds no genesis of this scope`);
  return written.found.value as GenesisRecord;
}

/**
 * Other bytes at the founding root's key: that observation is judged as a root at once (damage and an unsupported
 * root keep their answer), and a supported root of another writer is authenticated cold before the round goes on.
 */
async function followFound(ordinary: Ordinary, found: Classified<RootClass>): Promise<void> {
  const seen = judgeRoot(ordinary.context, found);
  if (seen.kind === 'missing') throw evidence(`${EPOCH_KEY} was answered as existing, but is missing`);
  await ordinary.readOp(() => syncTo(ordinary.context, seen.root, ordinary.deadline));
}

/** Step 4: the founding root; once written it is the accepted root and the opening the replayed state. */
async function createRoot(ordinary: Ordinary, genesis: GenesisRecord, opening: ChainEntry): Promise<void> {
  const { scope, state } = ordinary.context;
  const root = foundingRoot(genesis);
  const bytes = recordBytes(root);
  const check = (record: unknown): Checked<unknown> => ({ ok: classifyRoot(record, scope) });
  const written = await createFounding(ordinary, EPOCH_KEY, bytes, check);
  if (written.kind === 'other') return followFound(ordinary, written.found as Classified<RootClass>);
  state.observed = { root, bytes, token: written.token };
  state.genesisChecked = true;
  const replay = stateAfter(scope, opening.entry);
  state.install(replay);
  state.noteCommitted(opening.entry, replay);
}

/**
 * Bootstraps the journal of a store whose root is missing, or finds that it has a root after all; the commit then
 * starts its round again. A request that preflight refuses on the empty state is refused before anything is written.
 */
export async function bootstrap(ordinary: Ordinary, admitted: AdmittedRequest, preflight: Preflight): Promise<void> {
  const { context } = ordinary;
  const absent = await ordinary.readOp(() => observeAbsent(context, ordinary.deadline));
  if (absent.kind === 'present') return;
  if (absent.bootstrap === 'incomplete') {
    preflight(stateAfter(context.scope, absent.opening.entry));
    return createRoot(ordinary, absent.genesis, absent.opening);
  }
  const { at, by } = admitted.request;
  const planned = firstOpening(context.scope, newEpochId(), at, by);
  preflight(stateAfter(context.scope, planned));
  context.founding?.();
  await createOpening(ordinary, planned);
  const genesis = await createGenesis(ordinary, planned);
  const opening = await ordinary.readOp(() => namedOpening(context, genesis, ordinary.deadline));
  await createRoot(ordinary, genesis, opening);
}
