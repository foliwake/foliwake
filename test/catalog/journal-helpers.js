// Builders for the journal conformance suite (journal-conformance.js): requests as a client makes them, a store
// view that loses replies, and entries written past the engine's writer (a stale or damaged writer).
import { canonicalBytes, digestRecord } from '@foliwake/versioned-repository/canonical';
import { StoreError } from '@foliwake/versioned-repository/store';

import { headKey, newItemId, newRequestId, openCatalog, requestTime } from '../../dist/catalog/index.js';
import { readJournal } from '../../dist/catalog/journal/chain.js';
import { entryKey } from '../../dist/catalog/journal/keys.js';

export const BY = 'acct_0123456789abcdef';
export const ENTRY_KEY = /^(.*\/)?catalog\/v1\/journal\/ep_[0-9a-hjkmnp-tv-z]{20}\/\d{12}\.json$/;

let site = 0;
/** A scope of its own for each test: the site id is part of every entry. */
export const freshScope = () => ({ org: 'default', site: `s${process.pid}-${Date.now()}-${++site}` });

/** A request as a client makes it: an id that carries `at` (default: now) and the principal. */
export function request(changes, { at = requestTime(new Date()), id = newRequestId(at) } = {}) {
  return { id, by: BY, changes };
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

/** A catalog over `store` with its own cache, as another process would have. */
export const catalogOf = (store, scope, options = {}) => openCatalog({ store, scope, ...options });

const MEMBERS = ['kind', 'get', 'getIfNoneMatch', 'head', 'getStream', 'readBounded', 'putIfMatch', 'throttleDelay'];

/** The members of a store, bound to it, so a view can replace some of them. */
function delegate(store) {
  const members = MEMBERS.filter((name) => store[name] !== undefined);
  const bound = (name) => (typeof store[name] === 'function' ? store[name].bind(store) : store[name]);
  return Object.fromEntries(members.map((name) => [name, bound(name)]));
}

/**
 * A view of `store` whose create-only writes of matching keys lose their reply `times` times: `after` the write
 * landed, or `before` it was sent. `when` may be a list, one mode per lost reply in turn. Either way the writer sees
 * an ambiguous failure.
 */
export function losingReplies(store, { when, times = Array.isArray(when) ? when.length : 1, match = ENTRY_KEY }) {
  const state = { remaining: times, lost: [] };
  const modeOf = (n) => (Array.isArray(when) ? when[n] : when);
  const putCreateOnly = async (key, bytes, type) => {
    if (state.remaining === 0 || !match.test(key)) return store.putCreateOnly(key, bytes, type);
    state.remaining -= 1;
    const mode = modeOf(state.lost.length);
    state.lost.push(key);
    if (mode === 'after') await store.putCreateOnly(key, bytes, type);
    throw new StoreError('ambiguous', `test: the reply to the write of ${key} was lost (${mode})`);
  };
  return { ...delegate(store), putCreateOnly, state };
}

/** The journal of `scope` as the engine's chain reader finds it. */
export async function chainOf(store, scope) {
  return (await readJournal(store, scope)).entries;
}

/**
 * Writes one entry after the last entry of the journal, past the engine's writer (no preflight): what a stale or
 * damaged writer would leave. `edit` may change the entry before it is written.
 */
export async function writeRaw(store, scope, changes, { at = requestTime(new Date()), id, edit = (e) => e } = {}) {
  const entries = await chainOf(store, scope);
  const last = entries.at(-1);
  const requestRecord = { id: id ?? newRequestId(at), at, by: BY, payload: digestRecord(changes) };
  const entry = edit({
    schema: 'catalog-entry/1',
    scope,
    epoch: last.entry.epoch,
    seq: last.entry.seq + 1,
    prev: last.digest,
    request: requestRecord,
    job: null,
    changes,
  });
  const written = await store.putCreateOnly(entryKey(entry.epoch, entry.seq), canonicalBytes(entry));
  if (written.status !== 'created') throw new Error(`test: ${entry.seq} exists`);
  return entry;
}

/** Writes the head of `epoch` at `seq`, over whatever is there. */
export async function setHead(store, epoch, seq) {
  const bytes = canonicalBytes({ schema: 'catalog-head/1', epoch, seq, snapshot: null });
  const current = await store.get(headKey(epoch));
  const written =
    current.status === 'ok'
      ? await store.putIfMatch(headKey(epoch), bytes, current.token)
      : await store.putCreateOnly(headKey(epoch), bytes);
  if (written.status !== 'ok' && written.status !== 'created') throw new Error(`test: head not written`);
}

/** The stored record at `key`. */
export async function recordAt(store, key) {
  const found = await store.get(key);
  return found.status === 'ok' ? JSON.parse(found.body.toString('utf8')) : null;
}

/** Replaces the head of `epoch` with any bytes (a damaged head), over whatever is there. */
export async function setHeadBytes(store, epoch, bytes) {
  const current = await store.get(headKey(epoch));
  const body = Buffer.from(bytes);
  const written =
    current.status === 'ok'
      ? await store.putIfMatch(headKey(epoch), body, current.token)
      : await store.putCreateOnly(headKey(epoch), body);
  if (written.status !== 'ok' && written.status !== 'created') throw new Error(`test: head not written`);
}
