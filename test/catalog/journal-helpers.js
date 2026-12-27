// Builders for the journal conformance suite (journal-conformance.js): requests as a client makes them, a store view
// that loses replies, and entries written past the engine's writer (a stale writer's candidate, or damage).
import { canonicalBytes, digestRecord } from '@foliwake/versioned-repository/canonical';
import { StoreError } from '@foliwake/versioned-repository/store';

import {
  EPOCH_KEY,
  entryKey,
  newItemId,
  newRequestId,
  requestTime,
  timeOfRequestId,
} from '../../dist/catalog/index.js';
import { newCatalogProcess, openCatalog } from '../../dist/catalog/journal/catalog.js';
import { schemaOf } from './reference-entry.js';

export const BY = 'acct_0123456789abcdef';
export const ENTRY_KEY = /^(.*\/)?catalog\/v1\/journal\/ep_[0-9a-hjkmnp-tv-z]{20}\/\d{12}\.json$/;
export const ROOT_KEY = /^(.*\/)?catalog\/v1\/epoch\.json$/;

let site = 0;
/** A scope of its own for each test: the site id is part of every entry. */
export const freshScope = () => ({ org: 'default', site: `s${process.pid}-${Date.now()}-${++site}` });

/** A request as a client makes it: an id that carries `at` (default: now) and the principal. */
export function request(changes, { at = requestTime(new Date()), id = newRequestId(at), by = BY } = {}) {
  return { id, by, changes };
}

const sha = (n) => (n % 16).toString(16).repeat(64);

/** A new picture at `path`. */
export function createPicture(scope, path, n = 1) {
  const version = { sha256: sha(n), ext: 'png', bytes: 1000 + n, class: 'private' };
  return { op: 'item.create', item: newItemId(scope), kind: 'image', path, title: `Picture ${n}`, version };
}

/** One more version of a picture item at revision `rev`. */
export function addPicture(item, rev, n = 2) {
  const version = { sha256: sha(n), ext: 'png', bytes: 2000 + n, class: 'private' };
  return { op: 'version.add', item, expect: { rev }, version };
}

/** A catalog over `store` in a process of its own, as another process would have it. */
export const catalogOf = (store, scope, options = {}) =>
  openCatalog({ store, scope, ...options }, { process: newCatalogProcess() });

const MEMBERS = ['kind', 'get', 'getIfNoneMatch', 'head', 'getStream', 'readBounded', 'putIfMatch', 'throttleDelay'];

/** The members of a store, bound to it, so a view can replace some of them. */
export function delegate(store) {
  const members = MEMBERS.filter((name) => store[name] !== undefined);
  const bound = (name) => (typeof store[name] === 'function' ? store[name].bind(store) : store[name]);
  return { putCreateOnly: store.putCreateOnly.bind(store), ...Object.fromEntries(members.map((n) => [n, bound(n)])) };
}

/**
 * A view of `store` whose create-only writes of matching keys lose their reply `times` times: `after` the write
 * landed, or `before` it was sent. `when` may be a list, one mode per lost reply in turn. Either way the writer sees
 * an ambiguous failure.
 */
export function losingReplies(store, { when, times = Array.isArray(when) ? when.length : 1, match = ENTRY_KEY }) {
  const state = { remaining: times, lost: [] };
  const modeOf = (n) => (Array.isArray(when) ? when[n] : when);
  const putCreateOnly = async (key, bytes, type, options) => {
    if (state.remaining === 0 || !match.test(key)) return store.putCreateOnly(key, bytes, type, options);
    state.remaining -= 1;
    const mode = modeOf(state.lost.length);
    state.lost.push(key);
    if (mode === 'after') await store.putCreateOnly(key, bytes, type);
    throw new StoreError('ambiguous', `test: the reply to the write of ${key} was lost (${mode})`);
  };
  return { ...delegate(store), putCreateOnly, state };
}

/** The stored record at `key`. */
export async function recordAt(store, key) {
  const found = await store.get(key);
  return found.status === 'ok' ? JSON.parse(found.body.toString('utf8')) : null;
}

/** The root and the entry at its tip, as stored. */
export async function tipOf(store) {
  const root = await recordAt(store, EPOCH_KEY);
  return { root, entry: await recordAt(store, entryKey(root.epoch, root.tip.seq)) };
}

/** The time of an entry is the one in its request id, which may be of an earlier second; now without an id. */
const timeOf = (id) => (id === undefined ? requestTime(new Date()) : timeOfRequestId(id));

/**
 * Writes a candidate at `tip + 1` past the engine's writer (no preflight): what a writer that stopped before its root
 * write leaves, or with `edit`, damage. The root is not moved.
 */
export async function writeCandidate(store, scope, changes, { id, at = timeOf(id), by = BY, edit } = {}) {
  const { root } = await tipOf(store);
  const requestRecord = { id: id ?? newRequestId(at), at, by, payload: digestRecord(changes) };
  const fields = { scope, epoch: root.epoch, seq: root.tip.seq + 1, prev: root.tip.entry };
  const built = { schema: schemaOf(changes), ...fields, request: requestRecord, job: null, changes };
  const entry = edit ? edit(built) : built;
  const written = await store.putCreateOnly(entryKey(root.epoch, root.tip.seq + 1), canonicalBytes(entry));
  if (written.status !== 'created') throw new Error(`test: ${root.tip.seq + 1} exists`);
  return entry;
}
