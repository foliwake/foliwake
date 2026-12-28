// A minimal reference replay of the catalog journal (docs/contracts/media-catalog.md §3–§4): enough to rebuild the
// golden vectors and to check them. It knows the changes the vectors use (`epoch.open`, `item.create`,
// `version.add`, `item.edit`, `item.move`, `item.trash`, `item.restore`) and stops at anything else. Reading a store
// (epochs, head) is in reference-store.js. The engine's own replay replaces both; the vectors stay the shared truth of
// all of them.
import { IntegrityError, KINDS_3, checkEntryShape, digestOf, isOpening } from './reference-entry.js';

export { IntegrityError } from './reference-entry.js';

export const DAY_MS = 24 * 60 * 60 * 1000;

/** A change that does not hold against the state before it: the whole entry is void (contract §4.2). */
class Void extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

const sameRecord = (a, b) => digestOf(a, 'a scope') === digestOf(b, 'a scope');

/** The state before the first entry of a scope. */
export function emptyState(scope) {
  return {
    schema: 'catalog-state/1',
    scope,
    epoch: null,
    seq: 0,
    journal_time: null,
    items: {},
    requests: {},
    jobs: {},
  };
}

/** Which item holds `path`, as its current path or as an alias; null when the path is free. */
function holderOf(state, path) {
  const items = Object.values(state.items);
  return items.find((item) => item.path === path || item.aliases.includes(path)) ?? null;
}

function itemAt(state, change) {
  const item = Object.hasOwn(state.items, change.item) ? state.items[change.item] : undefined;
  if (!item) throw new Void('unknown-item');
  if (item.rev !== change.expect.rev) throw new Void('item-changed');
  return item;
}

/** An item that takes the change: one in the trash takes none but a restore. */
function activeItemAt(state, change) {
  const item = itemAt(state, change);
  if (item.state === 'trashed') throw new Void('item-trashed');
  return item;
}

const stamp = (entry) => ({ at: entry.request.at, by: entry.request.by });

function openEpoch(state, change, entry) {
  state.epoch = entry.epoch;
}

function createItem(state, change, entry) {
  if (Object.hasOwn(state.items, change.item)) throw new Void('item-exists');
  if (holderOf(state, change.path)) throw new Void('name-taken');
  state.items[change.item] = {
    id: change.item,
    kind: change.kind,
    path: change.path,
    title: change.title,
    aliases: [],
    tags: [],
    fields: {},
    origins: [],
    state: 'active',
    rev: 1,
    current: 1,
    versions: [{ ...change.version, n: 1, ...stamp(entry) }],
    created: stamp(entry),
  };
}

function addVersion(state, change, entry) {
  const item = activeItemAt(state, change);
  if (!KINDS_3[item.kind].exts.includes(change.version.ext)) throw new Void('kind-differs');
  const n = item.versions.length + 1;
  item.versions.push({ ...change.version, n, ...stamp(entry) });
  item.current = n;
  item.rev += 1;
}

function editItem(state, change) {
  const item = activeItemAt(state, change);
  const { set } = change;
  if (set.title !== undefined) item.title = set.title;
  if (set.tags !== undefined) item.tags = [...set.tags].sort();
  if (set.fields !== undefined) item.fields = { ...item.fields, ...set.fields };
  item.rev += 1;
}

function moveItem(state, change) {
  const item = activeItemAt(state, change);
  if (change.to === item.path) throw new Void('same-path');
  const holder = holderOf(state, change.to);
  if (holder && holder.id !== item.id) throw new Void('name-taken');
  const aliases = item.aliases.filter((alias) => alias !== change.to);
  item.aliases = [...aliases, item.path].sort();
  item.path = change.to;
  item.rev += 1;
}

function trashItem(state, change, entry) {
  const item = itemAt(state, change);
  if (item.state === 'trashed') throw new Void('same-state');
  item.state = 'trashed';
  item.trashed = stamp(entry);
  item.rev += 1;
}

function restoreItem(state, change) {
  const item = itemAt(state, change);
  if (item.state === 'active') throw new Void('same-state');
  item.state = 'active';
  delete item.trashed;
  item.rev += 1;
}

/** What each known change does; a Map, so a name such as `toString` is no change. Shapes: reference-entry.js. */
const CHANGES = new Map([
  ['epoch.open', openEpoch],
  ['item.create', createItem],
  ['version.add', addVersion],
  ['item.edit', editItem],
  ['item.move', moveItem],
  ['item.trash', trashItem],
  ['item.restore', restoreItem],
]);

function fail(entry, problem) {
  throw new IntegrityError(`entry ${entry.seq}: ${problem}`);
}

/** An opening continues the chain exactly where the epoch before it ends (contract §2.2). */
function requireOpening(state, entry, previousDigest) {
  const [open] = entry.changes;
  if (open.previous !== state.epoch) fail(entry, 'epoch.open does not name the epoch before it');
  if (entry.epoch === state.epoch) fail(entry, 'epoch.open opens the epoch it is in');
  if (open.last_seq !== state.seq) fail(entry, 'epoch.open does not name the last sequence');
  if (open.last_entry !== previousDigest) fail(entry, 'epoch.open does not name the last entry');
}

/** Fails when the entry is not the next one of this journal: scope, sequence, `prev` and epoch (§4.3). */
function requirePlace(state, entry, previousDigest) {
  if (!sameRecord(entry.scope, state.scope)) fail(entry, 'another scope');
  if (entry.seq !== state.seq + 1) fail(entry, `expected ${state.seq + 1}`);
  if (entry.prev !== previousDigest) fail(entry, 'prev is not the entry before it');
  if (isOpening(entry)) return requireOpening(state, entry, previousDigest);
  if (state.epoch === null) fail(entry, 'the first entry of a journal must open an epoch');
  if (entry.epoch !== state.epoch) fail(entry, 'another epoch');
}

/** The time an entry is judged at: the later of journal time and its own `request.at` (contract §4). */
const judgedAt = (state, entry) => laterOf(state.journal_time, entry.request.at);
const laterOf = (a, b) => (a !== null && Date.parse(a) >= Date.parse(b) ? a : b);

/** The reason the request itself makes the entry void, or null (contract §4.2: reused, expired). */
function requestVoid(state, entry) {
  if (Object.hasOwn(state.requests, entry.request.id)) return 'request-reused';
  const age = Date.parse(judgedAt(state, entry)) - Date.parse(entry.request.at);
  return age > DAY_MS ? 'request-expired' : null;
}

/** All changes on a copy of the state, in order: applied together or not at all. */
function withChanges(state, entry) {
  const next = structuredClone(state);
  for (const change of entry.changes) CHANGES.get(change.op)(next, change, entry);
  return next;
}

function outcomeOf(state, entry) {
  const refused = requestVoid(state, entry);
  if (refused) return { state, result: 'void', reason: refused };
  try {
    return { state: withChanges(state, entry), result: 'applied' };
  } catch (error) {
    if (!(error instanceof Void)) throw error;
    return { state, result: 'void', reason: error.reason };
  }
}

/** The first record of a request id stands; a later entry with that id is recorded beside it (contract §4.2). */
function recordRequest(state, entry, outcome) {
  const { id, payload } = entry.request;
  if (Object.hasOwn(state.requests, id)) {
    const first = state.requests[id];
    first.later = [...(first.later ?? []), { seq: entry.seq, payload }];
    return;
  }
  const record = { seq: entry.seq, payload, result: outcome.result };
  state.requests[id] = outcome.reason ? { ...record, reason: outcome.reason } : record;
}

/**
 * An opening is structural: it is never void (contract §2.2). Its request must be fresh and admissible, and the
 * state after it is in the epoch it opens; otherwise the store and the replay would disagree on the epoch.
 */
function requireOpened(entry, outcome) {
  if (outcome.result === 'void') fail(entry, `an opening cannot be void (${outcome.reason})`);
  if (outcome.state.epoch !== entry.epoch) fail(entry, 'the opening did not open its epoch');
}

/** The state after one more entry; `previousDigest` is the digest of the entry before it (null before the first). */
export function applyEntry(state, entry, previousDigest) {
  checkEntryShape(entry);
  requirePlace(state, entry, previousDigest);
  const outcome = outcomeOf(state, entry);
  if (isOpening(entry)) requireOpened(entry, outcome);
  const next = structuredClone(outcome.state);
  recordRequest(next, entry, outcome);
  next.seq = entry.seq;
  next.journal_time = judgedAt(state, entry);
  return next;
}

/**
 * The state after every entry, in order. `entries` must be a chain the store reader has authenticated
 * (reference-store.js `readJournal`): replay checks each entry against the one before it, and leaves to the chain
 * the rules of the whole history, such as an epoch never being opened twice (contract §4).
 */
export function replay(scope, entries) {
  return replayFrom(emptyState(scope), null, entries);
}

/**
 * The state after `entries`, starting from `state`, whose last entry has the digest `previousDigest`. The same
 * precondition as `replay`: `entries` continue a chain the store reader has authenticated from entry 1.
 */
export function replayFrom(state, previousDigest, entries) {
  let current = state;
  let previous = previousDigest;
  for (const entry of entries) {
    current = applyEntry(current, entry, previous);
    previous = digestOf(entry, `entry ${entry.seq}`);
  }
  return current;
}
