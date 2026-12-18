// A minimal reference replay of the catalog journal (docs/contracts/media-catalog.md §3–§5): enough to rebuild the
// golden vectors and to check them. It knows the changes the vectors use (`epoch.open`, `item.create`,
// `version.add`, `item.edit`, `item.move`) and nothing of stores, jobs or snapshots of more than one shard.
// The engine's own replay replaces it; the vectors stay the shared truth of both.
import { digestRecord } from '@foliwake/versioned-repository/canonical';

export const DAY_MS = 24 * 60 * 60 * 1000;

/** An entry that is not part of this journal at all: replay stops, it is never skipped (contract §4.3). */
export class IntegrityError extends Error {}

/** A change that does not hold against the state before it: the whole entry is void (contract §4.2). */
class Void extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

const sameScope = (a, b) => digestRecord(a) === digestRecord(b);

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
  const item = state.items[change.item];
  if (!item) throw new Void('unknown-item');
  if (item.rev !== change.expect.rev) throw new Void('item-changed');
  return item;
}

const stamp = (entry) => ({ at: entry.request.at, by: entry.request.by });

const CHANGES = {
  'epoch.open'(state, change, entry) {
    if (state.epoch !== change.previous) throw new IntegrityError(`entry ${entry.seq} opens an epoch on another one`);
    state.epoch = entry.epoch;
  },

  'item.create'(state, change, entry) {
    if (state.items[change.item]) throw new Void('item-exists');
    if (holderOf(state, change.path)) throw new Void('name-taken');
    const version = { ...change.version, n: 1, ...stamp(entry) };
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
      versions: [version],
      created: stamp(entry),
    };
  },

  'version.add'(state, change, entry) {
    const item = itemAt(state, change);
    const n = item.versions.length + 1;
    item.versions.push({ ...change.version, n, ...stamp(entry) });
    item.current = n;
    item.rev += 1;
  },

  'item.edit'(state, change) {
    const item = itemAt(state, change);
    if (change.set.title !== undefined) item.title = change.set.title;
    if (change.set.tags !== undefined) item.tags = [...change.set.tags].sort();
    if (change.set.fields !== undefined) item.fields = { ...item.fields, ...change.set.fields };
    item.rev += 1;
  },

  'item.move'(state, change) {
    const item = itemAt(state, change);
    const holder = holderOf(state, change.to);
    if (holder && holder.id !== item.id) throw new Void('name-taken');
    const aliases = item.aliases.filter((alias) => alias !== change.to);
    item.aliases = [...aliases, item.path].sort();
    item.path = change.to;
    item.rev += 1;
  },
};

/** Fails when the entry is not the next one of this journal: scope, sequence, epoch and `prev` (contract §4.3). */
function requireNext(state, entry, previousDigest) {
  if (entry.schema !== 'catalog-entry/1') throw new IntegrityError(`entry ${entry.seq}: unknown schema`);
  if (!sameScope(entry.scope, state.scope)) throw new IntegrityError(`entry ${entry.seq}: another scope`);
  if (entry.seq !== state.seq + 1) throw new IntegrityError(`entry ${entry.seq}: expected ${state.seq + 1}`);
  if (entry.prev !== previousDigest) throw new IntegrityError(`entry ${entry.seq}: prev is not the entry before it`);
  if (entry.request.payload !== digestRecord(entry.changes)) {
    throw new IntegrityError(`entry ${entry.seq}: the payload digest is not of its changes`);
  }
  const opens = entry.changes.some((change) => change.op === 'epoch.open');
  if (!opens && entry.epoch !== state.epoch) throw new IntegrityError(`entry ${entry.seq}: another epoch`);
}

/** The reason the request itself makes the entry void, or null (contract §4.2: reused, expired). */
function requestVoid(state, entry) {
  if (state.requests[entry.request.id]) return 'request-reused';
  const at = Date.parse(entry.request.at);
  const before = state.journal_time === null ? at : Date.parse(state.journal_time);
  return at < before - DAY_MS ? 'request-expired' : null;
}

/** All changes on a copy of the state: applied together or not at all. */
function withChanges(state, entry) {
  const next = structuredClone(state);
  for (const change of entry.changes) {
    const apply = CHANGES[change.op];
    if (!apply) throw new IntegrityError(`entry ${entry.seq}: unknown change ${change.op}`);
    apply(next, change, entry);
  }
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

const laterOf = (a, b) => (a !== null && Date.parse(a) >= Date.parse(b) ? a : b);

/** The first result of a request id stands; a later entry with the same id leaves it as it is (contract §4.2). */
function recordRequest(state, entry, outcome) {
  if (state.requests[entry.request.id]) return;
  const record = { seq: entry.seq, payload: entry.request.payload, result: outcome.result };
  state.requests[entry.request.id] = outcome.reason ? { ...record, reason: outcome.reason } : record;
}

/** The state after one more entry; `previousDigest` is the digest of the entry before it (null before the first). */
export function applyEntry(state, entry, previousDigest) {
  requireNext(state, entry, previousDigest);
  const outcome = outcomeOf(state, entry);
  const next = structuredClone(outcome.state);
  recordRequest(next, entry, outcome);
  next.seq = entry.seq;
  next.journal_time = laterOf(state.journal_time, entry.request.at);
  return next;
}

/** The state after every entry, in order. */
export function replay(scope, entries) {
  let state = emptyState(scope);
  let previous = null;
  for (const entry of entries) {
    state = applyEntry(state, entry, previous);
    previous = digestRecord(entry);
  }
  return state;
}

/** A snapshot of one shard: the manifest and its shard record (contract §5). */
export function snapshotOf(state, lastEntry) {
  const { items, requests, jobs, journal_time: journalTime } = state;
  const shard = {
    schema: 'catalog-shard/1',
    index: 0,
    of: 1,
    items,
    meta: { requests, jobs, journal_time: journalTime },
  };
  const digest = digestRecord(shard);
  const manifest = {
    schema: 'catalog-snapshot/1',
    scope: state.scope,
    epoch: state.epoch,
    seq: state.seq,
    entry: digestRecord(lastEntry),
    state: digestRecord(state),
    shards: [{ key: `catalog/v1/snapshots/shards/${digest.slice('sha256:'.length)}.json`, digest }],
  };
  return { manifest, shards: [shard] };
}

/** The state a snapshot stands for, put together from its shards. */
export function stateOfSnapshot(manifest, shards) {
  const meta = shards.find((shard) => shard.meta !== undefined)?.meta;
  const items = Object.assign({}, ...shards.map((shard) => shard.items));
  const { scope, epoch, seq } = manifest;
  return {
    schema: 'catalog-state/1',
    scope,
    epoch,
    seq,
    journal_time: meta.journal_time,
    items,
    requests: meta.requests,
    jobs: meta.jobs,
  };
}

/** The bindings digest of a page (contract §7.3): of its versions and uses, values included. */
export const bindingsDigest = (assets) => digestRecord({ versions: assets.versions, uses: assets.uses });
