// The checks of a materialized catalog state (docs/contracts/media-catalog.md §4, §5): a state read from a snapshot
// must be one that a replay by this reader could have made, record by record, with the same grammar as the entries
// (reference-entry.js) and the invariants replay keeps (one owner per path and alias). It is not a proof that the
// state is the replay of its journal; the anchor and the capabilities of the manifest answer for that.
import { KINDS, isAlt, isDigest, isItemIdOf, isPath, isTime, timeOfRequestId } from './reference-entry.js';

/** A snapshot that a reader must not use; it is skipped, never trusted in part (contract §5). */
export class SnapshotRejected extends Error {}

export function reject(problem) {
  throw new SnapshotRejected(problem);
}

const VOID_REASONS = [
  'request-reused',
  'request-expired',
  'unknown-item',
  'item-changed',
  'item-exists',
  'name-taken',
  'same-path',
  'kind-differs',
];
const ITEM_KEYS = [
  'aliases',
  'created',
  'current',
  'fields',
  'id',
  'kind',
  'origins',
  'path',
  'rev',
  'state',
  'tags',
  'title',
  'versions',
];
const VERSION_KEYS = ['at', 'by', 'bytes', 'class', 'ext', 'n', 'sha256'];
const SHA256 = /^[0-9a-f]{64}$/;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isString = (value) => typeof value === 'string';
const isSeq = (value) => Number.isSafeInteger(value) && value >= 1;
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const keysOf = (value) => Object.keys(value).sort().join();
const sameKeys = (value, keys) => isObject(value) && keysOf(value) === [...keys].sort().join();
const isSortedUnique = (list) => list.every((value, index) => index === 0 || list[index - 1] < value);
const isStamp = (value) => sameKeys(value, ['at', 'by']) && isTime(value.at) && isString(value.by) && value.by !== '';

function must(condition, problem) {
  if (!condition) reject(problem);
}

/** One version of an item: numbered from 1 in order, of its item's kind and of that kind's class (§4.1, §8). */
function requireVersion(id, kind, version, index) {
  const where = `item ${id} version ${index + 1}`;
  must(sameKeys(version, VERSION_KEYS), `${where}: fields this reader does not know`);
  must(version.n === index + 1, `${where}: numbered ${version.n}`);
  must(isString(version.sha256) && SHA256.test(version.sha256), `${where}: no sha256`);
  must(isCount(version.bytes), `${where}: the size is not a safe integer`);
  must(isString(version.ext) && KINDS[kind].exts.includes(version.ext), `${where}: .${version.ext} is not ${kind}`);
  must(version.class === KINDS[kind].class, `${where}: a version of the kind ${kind} must be ${KINDS[kind].class}`);
  must(isStamp({ at: version.at, by: version.by }), `${where}: no time and principal`);
}

/** The item's own fields: names, grammar and the values replay gives (§4.4). */
function requireItemFields(scope, id, item) {
  must(sameKeys(item, ITEM_KEYS), `item ${id} has fields this reader does not know`);
  must(isItemIdOf(scope, id) && item.id === id, `item ${id} is filed under another id, or not an id`);
  must(isString(item.kind) && Object.hasOwn(KINDS, item.kind), `item ${id}: unknown kind`);
  must(isPath(item.path), `item ${id}: the path is not a path`);
  must(isString(item.title), `item ${id}: the title is not a text`);
  must(item.state === 'active', `item ${id}: the state ${item.state} is reserved`);
  must(Array.isArray(item.origins) && item.origins.length === 0, `item ${id}: origins are reserved`);
  must(
    isObject(item.fields) && Object.keys(item.fields).every((key) => key === 'alt'),
    `item ${id}: a field this reader does not know`,
  );
  must(item.fields.alt === undefined || isAlt(item.fields.alt), `item ${id}: alt is not a text or texts`);
  must(isStamp(item.created), `item ${id}: created is not a time and principal`);
}

/** Lists of the item: aliases (paths, sorted, never its own path) and tags (texts, sorted). */
function requireItemLists(id, item) {
  const { aliases, tags } = item;
  must(Array.isArray(aliases) && aliases.every(isPath) && isSortedUnique(aliases), `item ${id}: bad aliases`);
  must(!aliases.includes(item.path), `item ${id}: its path is also its alias`);
  must(Array.isArray(tags) && tags.every(isString), `item ${id}: tags are not texts`);
  must(
    tags.every((tag, index) => index === 0 || tags[index - 1] <= tag),
    `item ${id}: tags are not sorted`,
  );
}

function requireItem(scope, id, item) {
  requireItemFields(scope, id, item);
  requireItemLists(id, item);
  must(isSeq(item.rev), `item ${id}: rev is not a revision`);
  must(Array.isArray(item.versions) && item.versions.length > 0, `item ${id}: no versions`);
  item.versions.forEach((version, index) => requireVersion(id, item.kind, version, index));
  must(Number.isSafeInteger(item.current), `item ${id}: current is not a number`);
  must(item.current >= 1 && item.current <= item.versions.length, `item ${id}: current is not a version`);
}

/** Every path and alias has one owner (§4.1: `name-taken`). */
function requireOneOwnerPerName(items) {
  const owners = new Map();
  for (const item of Object.values(items)) {
    for (const name of [item.path, ...item.aliases]) {
      must(!owners.has(name), `${name} is held by ${owners.get(name)} and ${item.id}`);
      owners.set(name, item.id);
    }
  }
}

/** `later`: absent, or rows of later sequences in journal order (§4.2). */
function requireLater(id, record, seq) {
  if (!Object.hasOwn(record, 'later')) return;
  const { later } = record;
  must(Array.isArray(later) && later.length > 0, `request ${id}: later is not a list of rows`);
  let previous = record.seq;
  for (const row of later) {
    must(sameKeys(row, ['payload', 'seq']) && isDigest(row.payload), `request ${id}: a later row is malformed`);
    must(isSeq(row.seq) && row.seq > previous && row.seq <= seq, `request ${id}: later rows are out of order`);
    previous = row.seq;
  }
}

/** A request record: an id of the grammar, its sequence, payload, result and reason (§4.2). */
function requireRequest(id, record, seq) {
  must(timeOfRequestId(id) !== null, `request ${id}: not a request id`);
  must(isObject(record), `request ${id}: not a record`);
  const voided = record.result === 'void';
  const outcome = Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'later'));
  const expected = voided ? ['payload', 'reason', 'result', 'seq'] : ['payload', 'result', 'seq'];
  must(sameKeys(outcome, expected), `request ${id}: a record this reader does not know`);
  must(record.result === 'applied' || voided, `request ${id}: unknown result`);
  must(!voided || VOID_REASONS.includes(record.reason), `request ${id}: unknown reason`);
  must(isSeq(record.seq) && record.seq <= seq, `request ${id}: seq is not of this state`);
  must(isDigest(record.payload), `request ${id}: payload is not a digest`);
  requireLater(id, record, seq);
}

/**
 * Fails unless `state` is one a replay by this reader could have made: every item, request record and job, journal
 * time, and one owner per name. A job is refused: this reader knows none.
 */
export function requireSupportedState(state) {
  const { scope, seq, items, requests, jobs } = state;
  must(isTime(state.journal_time), 'journal time is not a time');
  must(Object.keys(jobs).length === 0, 'the state holds jobs: this reader knows no jobs');
  for (const [id, item] of Object.entries(items)) requireItem(scope, id, item);
  requireOneOwnerPerName(items);
  for (const [id, record] of Object.entries(requests)) requireRequest(id, record, seq);
}
