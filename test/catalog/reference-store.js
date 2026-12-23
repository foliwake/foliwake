// Reading a catalog journal from a store, by the reference rules (docs/contracts/media-catalog.md §2): the root and
// genesis, the chain walked back from the root's tip to entry 1, and what a store without a root holds. Snapshots
// are reserved (contract §5), so nothing stands in for a full replay.
// A store here is a Map from key to record; it cannot see bytes, so canonical form and encodings are the engine's
// classifier tests. The engine's readers replace this; the vectors hold both to one result.
import { IntegrityError, digestOf, isEpochId, isOpening, shown } from './reference-entry.js';
import { replay } from './reference-replay.js';

export const EPOCH_KEY = 'catalog/v1/epoch.json';
export const GENESIS_KEY = 'catalog/v1/genesis.json';
export const MAX_SEQ = 999_999_999_999;

/** A root this reader does not read: of another format or state (contract §2.2). Not an integrity failure. */
export class UnsupportedRootError extends Error {}

const sequenceKey = (seq) => String(seq).padStart(12, '0');

export function entryKey(epoch, seq) {
  if (!Number.isSafeInteger(seq) || seq < 1 || seq > MAX_SEQ) throw new RangeError(`no entry ${seq}`);
  return `catalog/v1/journal/${epoch}/${sequenceKey(seq)}.json`;
}

function fail(problem) {
  throw new IntegrityError(problem);
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isString = (value) => typeof value === 'string';
const sameKeys = (value, keys) => isObject(value) && Object.keys(value).sort().join() === [...keys].sort().join();
const sameRecord = (a, b) => digestOf(a, 'a record') === digestOf(b, 'a record');
const isDigest = (value) => isString(value) && /^sha256:[0-9a-f]{64}$/.test(value);
const isSeq = (value) => Number.isSafeInteger(value) && value >= 1 && value <= MAX_SEQ;
const isGeneration = (value) => Number.isSafeInteger(value) && value >= 1;
const isRef = (value) => sameKeys(value, ['entry', 'seq']) && isSeq(value.seq) && isDigest(value.entry);

const ROOT_KEYS = ['admin', 'epoch', 'generation', 'opening', 'previous', 'schema', 'scope', 'state', 'tip'];
const GENESIS_KEYS = ['epoch', 'opening', 'schema', 'scope'];

/** The fields of a `catalog-epoch/2` root, whatever its state (contract §2.2, rule 4). */
function grammarProblem(root, scope) {
  if (!sameKeys(root, ROOT_KEYS)) return 'other fields than those of catalog-epoch/2';
  if (!isObject(root.scope) || !sameRecord(root.scope, scope)) return 'another scope';
  if (!isEpochId(root.epoch) || (root.previous !== null && !isEpochId(root.previous))) return 'bad epoch ids';
  if (!isRef(root.opening) || !isRef(root.tip)) return 'opening or tip is not {seq, entry}';
  if ((root.previous === null) !== (root.opening.seq === 1)) return 'previous is null exactly at opening 1';
  if (root.opening.seq > root.tip.seq) return 'the tip is before the opening';
  if (!isGeneration(root.generation)) return 'bad generation';
  if (!isString(root.state)) return 'state is not a text';
  if (root.admin !== null && !isObject(root.admin)) return 'admin is neither null nor an object';
  return null;
}

/** The root, classified by rules 1 to 8 of contract §2.2, in order; then its consistency rules. */
function checkRoot(root, scope) {
  if (!isObject(root) || !isString(root.schema)) fail(`${EPOCH_KEY}: not a record with a schema`);
  const version = /^catalog-epoch\/([1-9][0-9]{0,8})$/.exec(root.schema)?.[1];
  if (version !== undefined && version !== '2') throw new UnsupportedRootError(`${EPOCH_KEY}: ${root.schema}`);
  if (root.schema !== 'catalog-epoch/2') fail(`${EPOCH_KEY}: unknown schema`);
  const problem = grammarProblem(root, scope);
  if (problem) fail(`${EPOCH_KEY}: ${problem}`);
  if (root.state !== 'active') {
    if (root.admin === null) fail(`${EPOCH_KEY}: state ${shown(root.state)} without administrative data`);
    throw new UnsupportedRootError(`${EPOCH_KEY}: state ${shown(root.state)}`);
  }
  if (root.admin !== null) fail(`${EPOCH_KEY}: an active root has administrative data`);
  if (root.tip.seq === root.opening.seq && root.tip.entry !== root.opening.entry)
    fail(`${EPOCH_KEY}: the tip names another opening`);
  if (root.generation < root.tip.seq - root.opening.seq + 1) fail(`${EPOCH_KEY}: fewer generations than commits`);
  if (root.previous === null && root.generation < root.tip.seq) fail(`${EPOCH_KEY}: fewer generations than entries`);
  return root;
}

/** An entry read at the key of `epoch` and `seq` must say that epoch and that sequence (contract §2.3). */
function requireStoredAt(entry, epoch, seq) {
  const key = entryKey(epoch, seq);
  if (!isObject(entry) || !Array.isArray(entry.changes)) fail(`${key} is not an entry`);
  if (entry.epoch !== epoch || entry.seq !== seq)
    fail(`${key} holds entry ${shown(entry.seq)} of ${shown(entry.epoch)}: stored under another key`);
}

/** The entry at the key of `epoch` and `seq`, whose digest must be `digest`; anything else is an integrity failure. */
function entryAt(store, epoch, seq, digest) {
  const entry = store.get(entryKey(epoch, seq));
  if (entry === undefined) fail(`${entryKey(epoch, seq)} is missing`);
  if (digestOf(entry, entryKey(epoch, seq)) !== digest)
    fail(`${entryKey(epoch, seq)} is not the entry the chain names`);
  requireStoredAt(entry, epoch, seq);
  return entry;
}

/** The epoch an opening names before it, checked before it is used to build any key; `null` only at entry 1. */
function previousOf(opening, seq) {
  const { previous } = opening.changes[0];
  if (previous !== null && !isEpochId(previous))
    fail(`${entryKey(opening.epoch, seq)}: epoch.open names no epoch before it`);
  if (previous === null && seq !== 1) fail(`${entryKey(opening.epoch, seq)}: only entry 1 opens the first epoch`);
  return previous;
}

/** The current epoch's entries, from the root's tip back to its opening, which must be the one the root names. */
function currentEpoch(store, root) {
  const newer = [];
  let expected = root.tip.entry;
  for (let seq = root.tip.seq; seq >= root.opening.seq; seq -= 1) {
    const entry = entryAt(store, root.epoch, seq, expected);
    newer.push(entry);
    expected = entry.prev;
  }
  const opening = newer.at(-1);
  if (digestOf(opening, EPOCH_KEY) !== root.opening.entry) fail(`${EPOCH_KEY}: not the opening the root names`);
  if (!isOpening(opening)) fail(`${EPOCH_KEY} names no opening of its epoch`);
  const [open] = opening.changes;
  if (open.previous !== root.previous) fail(`${EPOCH_KEY}: previous is not the opening's`);
  if (open.last_seq !== root.opening.seq - 1 || open.last_entry !== opening.prev) fail(`${EPOCH_KEY}: bad opening`);
  return newer.reverse();
}

/**
 * The entries before an opening, back to entry 1: each is read under the epoch the chain is in at that point,
 * checked against the `prev` of the entry after it and against its key, and an opening moves the walk to its
 * `previous`. So a key under a closed epoch above its boundary, and an epoch outside the chain, are never read.
 */
function ancestryBefore(store, opening, epochsSeen) {
  const older = [];
  let epoch = previousOf(opening, opening.seq);
  let expected = opening.prev;
  for (let seq = opening.seq - 1; seq >= 1; seq -= 1) {
    const entry = entryAt(store, epoch, seq, expected);
    older.push(entry);
    expected = entry.prev;
    if (!isOpening(entry)) continue;
    if (epochsSeen.has(entry.epoch)) fail(`epoch ${shown(entry.epoch)} opens twice in one chain`);
    epochsSeen.add(entry.epoch);
    epoch = previousOf(entry, seq);
  }
  return older.reverse();
}

/** Genesis: exactly its four fields, of this scope (contract §2.2). */
function checkGenesis(genesis, scope) {
  if (!sameKeys(genesis, GENESIS_KEYS) || genesis.schema !== 'catalog-genesis/1') fail(`${GENESIS_KEY}: not genesis`);
  if (!isObject(genesis.scope) || !sameRecord(genesis.scope, scope)) fail(`${GENESIS_KEY}: another scope`);
  if (!isEpochId(genesis.epoch) || !isDigest(genesis.opening)) fail(`${GENESIS_KEY}: bad fields`);
  return genesis;
}

/** Genesis beside a root names entry 1 of the walked chain. */
function requireGenesisOf(store, scope, first) {
  const genesis = store.get(GENESIS_KEY);
  if (genesis === undefined) fail(`${GENESIS_KEY} is missing beside a root`);
  checkGenesis(genesis, scope);
  if (genesis.epoch !== first.epoch || genesis.opening !== digestOf(first, GENESIS_KEY))
    fail(`${GENESIS_KEY} does not name entry 1 of the chain`);
}

/**
 * A store without a root (contract §2.2): no genesis is no journal; genesis whose opening replay on the empty state
 * accepts, and no entry 2, is a bootstrap that stopped before its founding root. Anything else is an integrity failure.
 */
function readAbsent(store, scope) {
  const genesis = store.get(GENESIS_KEY);
  if (genesis === undefined) return { status: 'uninitialized', bootstrap: 'none', entries: [] };
  checkGenesis(genesis, scope);
  const opening = entryAt(store, genesis.epoch, 1, genesis.opening);
  replay(scope, [opening]);
  if (store.has(entryKey(genesis.epoch, 2))) fail(`${entryKey(genesis.epoch, 2)} exists, but ${EPOCH_KEY} is missing`);
  return { status: 'uninitialized', bootstrap: 'incomplete', entries: [] };
}

/** What a store holds: the authoritative journal from entry 1, or no journal yet (contract §2.2–§2.3). */
export function readStore(store, scope) {
  if (!store.has(EPOCH_KEY)) return readAbsent(store, scope);
  const root = checkRoot(store.get(EPOCH_KEY), scope);
  const newer = currentEpoch(store, root);
  const older = ancestryBefore(store, newer[0], new Set([root.epoch]));
  const entries = [...older, ...newer];
  requireGenesisOf(store, scope, entries[0]);
  return { status: 'journal', root, entries };
}

/** The authoritative journal of a store, in order, from entry 1; empty for a store without a journal yet. */
export function readJournal(store, scope) {
  return readStore(store, scope).entries;
}
