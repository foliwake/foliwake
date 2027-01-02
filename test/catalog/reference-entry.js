// The shape checks of a catalog entry (docs/contracts/media-catalog.md §3, §4.1, §4.3): everything about an entry
// that does not depend on the state. The reference replay runs them on the whole entry, every change included,
// before it looks at any request record or expectation, so an entry it cannot read is never mistaken for a void one.
import { digestRecord } from '@foliwake/versioned-repository/canonical';

/** An entry that is not part of this journal, or that this reader cannot read: replay stops (contract §4.3). */
export class IntegrityError extends Error {}

/** A value as a message shows it, never by its own `toString`: a JSON object may carry one that is no function. */
export function shown(value) {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return '(a value that cannot be shown)';
  }
}

/**
 * The digest of a record read from the journal. Canonical JSON refuses some JSON values (a fraction, a missing
 * field); in a record of the journal that is an integrity failure, so it is raised as one. Only the digest is
 * guarded: an error of the store itself is never turned into an integrity failure.
 */
export function digestOf(record, what) {
  try {
    return digestRecord(record);
  } catch (error) {
    if (error instanceof TypeError) throw new IntegrityError(`${what} is not canonical JSON: ${error.message}`);
    throw error;
  }
}

const ALPHABET = '[0-9a-hjkmnp-tv-z]';
const ID_OF_SCOPE = { site: new RegExp(`^as_${ALPHABET}{20}$`), library: new RegExp(`^ao_${ALPHABET}{20}$`) };
const EPOCH = new RegExp(`^ep_${ALPHABET}{20}$`);
const REQUEST_ID = new RegExp(`^rq_(\\d{8}T\\d{6}Z)_${ALPHABET}{12}$`);
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const ORIGINAL = /^[a-z0-9]{1,16}$/;
const SEGMENT = /^[a-z0-9][a-z0-9_-]*$/;
const PATH_MAX = 200;
const PATH_SEGMENTS_MAX = 10;

/** The kinds of `catalog-entry/1` (contract §4.1): the extensions of each kind and the class of its versions. */
export const KINDS = Object.freeze({
  image: { exts: ['jpg', 'png', 'webp', 'gif', 'avif'], class: 'private' },
  audio: { exts: ['mp3'], class: 'media' },
  text: { exts: ['csv', 'json', 'txt'], class: 'media' },
  geojson: { exts: ['geojson'], class: 'media' },
  indexed: { exts: ['fwix'], class: 'media' },
});

/** The kinds of `catalog-entry/2`: a file of any format too, whose versions say its `original` extension. */
export const KINDS_2 = Object.freeze({ ...KINDS, file: { exts: ['fwdl'], class: 'media' } });

/** The kinds of `catalog-entry/3`: a video too. */
export const KINDS_3 = Object.freeze({ ...KINDS_2, video: { exts: ['mp4'], class: 'media' } });

/** The kinds of `catalog-entry/4`: a picture may be an SVG too. */
export const KINDS_4 = Object.freeze({
  ...KINDS_3,
  image: { exts: ['jpg', 'png', 'webp', 'gif', 'avif', 'svg'], class: 'private' },
});
const KINDS_OF = {
  'catalog-entry/1': KINDS,
  'catalog-entry/2': KINDS_2,
  'catalog-entry/3': KINDS_3,
  'catalog-entry/4': KINDS_4,
};

const ENTRY_KEYS = ['changes', 'epoch', 'job', 'prev', 'request', 'schema', 'scope', 'seq'];
const REQUEST_KEYS = ['at', 'by', 'id', 'payload'];
const VERSION_KEYS = ['bytes', 'class', 'ext', 'sha256'];

const isString = (value) => typeof value === 'string';
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const sameKeys = (value, keys) => isObject(value) && Object.keys(value).sort().join() === [...keys].sort().join();

function must(condition, entry, problem) {
  if (!condition) throw new IntegrityError(`entry ${shown(entry?.seq)}: ${problem}`);
}

/** True for a path of contract §1: one to ten segments joined by `/`, at most 200 characters. */
export function isPath(value) {
  if (typeof value !== 'string' || value.length > PATH_MAX) return false;
  const segments = value.split('/');
  return segments.length <= PATH_SEGMENTS_MAX && segments.every((segment) => SEGMENT.test(segment));
}

/** `site` or `library`: the kind of scope a record names (contract §1). */
function scopeKind(scope) {
  if (sameKeys(scope, ['org', 'site']) && typeof scope.org === 'string' && typeof scope.site === 'string') {
    return 'site';
  }
  if (sameKeys(scope, ['library', 'org']) && typeof scope.org === 'string' && scope.library === true) return 'library';
  return null;
}

/** The time a request id carries, in the form of `request.at`; null when the id is not one. */
export function timeOfRequestId(id) {
  const match = typeof id === 'string' ? REQUEST_ID.exec(id) : null;
  if (!match) return null;
  const [, stamp] = match;
  const at = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T`;
  return `${at}${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}Z`;
}

/** True for a real UTC time to the second (`2026-01-05T09:00:00Z`). */
export function isTime(value) {
  if (typeof value !== 'string' || !TIME.test(value)) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value.replace('Z', '.000Z');
}

function checkRequest(entry) {
  const { request } = entry;
  must(sameKeys(request, REQUEST_KEYS), entry, 'the request is not {id, at, by, payload}');
  must(timeOfRequestId(request.id) !== null, entry, 'request.id is not rq_<time>_<12 characters>');
  must(isTime(request.at), entry, 'request.at is not a UTC time to the second');
  must(timeOfRequestId(request.id) === request.at, entry, 'request.at is not the time in the request id');
  must(typeof request.by === 'string' && request.by.length > 0, entry, 'request.by is not a principal');
  must(request.payload === digestOf(entry.changes, 'changes'), entry, 'the payload digest is not of its changes');
}

/** A version of a change: its fields, its extension among its kind's, and the class its kind fixes (§4.1, §8). */
function checkVersion(entry, version, kind) {
  const kinds = KINDS_OF[entry.schema];
  if (entry.schema !== 'catalog-entry/1' && version?.ext === 'fwdl') {
    must(sameKeys(version, [...VERSION_KEYS, 'original']), entry, 'a version of a file has other fields');
    must(isString(version.original) && ORIGINAL.test(version.original), entry, 'bad original extension');
  } else must(sameKeys(version, VERSION_KEYS), entry, 'a version is not {sha256, ext, bytes, class}');
  must(typeof version.sha256 === 'string' && SHA256.test(version.sha256), entry, 'a version has no sha256');
  must(isCount(version.bytes), entry, 'a version size is not a safe integer');
  must(isString(version.ext) && isString(version.class), entry, 'a version extension or class is not a text');
  if (kind === undefined) return;
  must(kinds[kind].exts.includes(version.ext), entry, `${shown(version.ext)} is not a format of the kind ${kind}`);
  must(version.class === kinds[kind].class, entry, `a version of the kind ${kind} must be ${kinds[kind].class}`);
}

/** A version of `version.add`: its kind is the item's, so only the class an extension implies is checked here. */
function checkAddedVersion(entry, version) {
  checkVersion(entry, version, undefined);
  const kinds = KINDS_OF[entry.schema];
  const kind = Object.keys(kinds).find((name) => kinds[name].exts.includes(version.ext));
  must(kind !== undefined, entry, `${shown(version.ext)} is a format of no kind`);
  must(version.class === kinds[kind].class, entry, `a version of the kind ${kind} must be ${kinds[kind].class}`);
}

/** An item id of the entry's scope; a value that is not a string is never coerced into one. */
function checkItemId(entry, id) {
  must(isString(id) && ID_OF_SCOPE[scopeKind(entry.scope)].test(id), entry, `bad item id ${JSON.stringify(id)}`);
}
const checkExpect = (entry, expect) => {
  must(sameKeys(expect, ['rev']) && Number.isSafeInteger(expect.rev) && expect.rev >= 1, entry, 'bad expect');
};

function checkAlt(entry, alt) {
  if (typeof alt === 'string') return;
  must(isObject(alt), entry, 'fields.alt is neither a text nor a map of texts');
  for (const text of Object.values(alt)) must(typeof text === 'string', entry, 'fields.alt holds a non-text');
}

function checkEdit(entry, set) {
  must(isObject(set) && Object.keys(set).length > 0, entry, 'item.edit sets nothing');
  for (const key of Object.keys(set)) must(['fields', 'tags', 'title'].includes(key), entry, `set.${key}`);
  if ('title' in set) must(typeof set.title === 'string', entry, 'set.title is not a text');
  if ('tags' in set) {
    must(Array.isArray(set.tags), entry, 'set.tags is not a list');
    for (const tag of set.tags) must(typeof tag === 'string', entry, 'a tag is not a text');
  }
  if ('fields' in set) {
    must(sameKeys(set.fields, ['alt']), entry, 'set.fields holds a field this reader does not know');
    checkAlt(entry, set.fields.alt);
  }
}

/** The fields and checks of each change of `catalog-entry/1` (§4.1); a Map, so no inherited name matches. */
const CHANGE_SHAPES = new Map([
  [
    'epoch.open',
    {
      keys: ['last_entry', 'last_seq', 'op', 'previous'],
      check: (entry, change) => {
        must(
          change.previous === null || (isString(change.previous) && EPOCH.test(change.previous)),
          entry,
          'epoch.open: bad previous epoch',
        );
        must(isCount(change.last_seq), entry, 'epoch.open: last_seq is not a sequence');
        must(
          change.last_entry === null || (isString(change.last_entry) && DIGEST.test(change.last_entry)),
          entry,
          'epoch.open: bad last_entry',
        );
      },
    },
  ],
  [
    'item.create',
    {
      keys: ['item', 'kind', 'op', 'path', 'title', 'version'],
      check: (entry, change) => {
        checkItemId(entry, change.item);
        const isKind = isString(change.kind) && Object.hasOwn(KINDS_OF[entry.schema], change.kind);
        must(isKind, entry, 'item.create: unknown kind');
        must(isPath(change.path), entry, `item.create: bad path ${shown(change.path)}`);
        must(typeof change.title === 'string', entry, 'item.create: the title is not a text');
        checkVersion(entry, change.version, change.kind);
      },
    },
  ],
  [
    'version.add',
    {
      keys: ['expect', 'item', 'op', 'version'],
      check: (entry, change) => {
        checkItemId(entry, change.item);
        checkExpect(entry, change.expect);
        checkAddedVersion(entry, change.version);
      },
    },
  ],
  [
    'item.edit',
    {
      keys: ['expect', 'item', 'op', 'set'],
      check: (entry, change) => {
        checkItemId(entry, change.item);
        checkExpect(entry, change.expect);
        checkEdit(entry, change.set);
      },
    },
  ],
  [
    'item.move',
    {
      keys: ['expect', 'item', 'op', 'to'],
      check: (entry, change) => {
        checkItemId(entry, change.item);
        checkExpect(entry, change.expect);
        must(isPath(change.to), entry, `item.move: bad path ${shown(change.to)}`);
      },
    },
  ],
]);

const ITEM_STATE = {
  keys: ['expect', 'item', 'op'],
  check: (entry, change) => {
    checkItemId(entry, change.item);
    checkExpect(entry, change.expect);
  },
};
const CHANGE_SHAPES_2 = new Map([...CHANGE_SHAPES, ['item.trash', ITEM_STATE], ['item.restore', ITEM_STATE]]);
const SHAPES_OF = {
  'catalog-entry/1': CHANGE_SHAPES,
  'catalog-entry/2': CHANGE_SHAPES_2,
  'catalog-entry/3': CHANGE_SHAPES_2,
  'catalog-entry/4': CHANGE_SHAPES_2,
};

/** The schema a writer gives an entry of these changes: the first that can say them all (contract §3). */
export function schemaOf(changes) {
  if (changes.some(({ version }) => version?.ext === 'svg')) return 'catalog-entry/4';
  if (changes.some(({ version }) => version?.ext === 'mp4')) return 'catalog-entry/3';
  const isNew = ({ op, version }) => op === 'item.trash' || op === 'item.restore' || version?.ext === 'fwdl';
  return changes.some(isNew) ? 'catalog-entry/2' : 'catalog-entry/1';
}

function checkChange(entry, change) {
  must(isObject(change) && typeof change.op === 'string', entry, 'a change has no op');
  const shape = SHAPES_OF[entry.schema].get(change.op);
  must(shape !== undefined, entry, `a change this reader does not know: ${shown(change.op)}`);
  must(sameKeys(change, shape.keys), entry, `${change.op} has other fields than ${shape.keys.join(', ')}`);
  shape.check(entry, change);
}

/** True for an epoch id (`ep_` and 20 characters of the alphabet of contract §1). */
export const isEpochId = (value) => isString(value) && EPOCH.test(value);

/** An opening holds `epoch.open` and nothing else (contract §2.2). */
export const isOpening = (entry) => entry.changes.length === 1 && entry.changes[0]?.op === 'epoch.open';

function checkChanges(entry) {
  must(Array.isArray(entry.changes) && entry.changes.length > 0, entry, 'changes is not a list of changes');
  for (const change of entry.changes) checkChange(entry, change);
  const opens = entry.changes.some((change) => change.op === 'epoch.open');
  must(!opens || isOpening(entry), entry, 'epoch.open shares its entry with other changes');
}

/**
 * Fails unless the entry is well formed on its own: its fields, its request, its job and every change. Run before
 * the entry is compared with any state, so that nothing a reader cannot read hides behind a void reason.
 */
export function checkEntryShape(entry) {
  must(sameKeys(entry, ENTRY_KEYS), entry, 'the entry has other fields than those of catalog-entry');
  must(isString(entry.schema) && Object.hasOwn(SHAPES_OF, entry.schema), entry, 'unknown schema');
  must(scopeKind(entry.scope) !== null, entry, 'the scope is neither a site nor the library');
  must(typeof entry.epoch === 'string' && EPOCH.test(entry.epoch), entry, 'bad epoch id');
  must(Number.isSafeInteger(entry.seq) && entry.seq >= 1, entry, 'seq is not a sequence number');
  must(entry.prev === null || (isString(entry.prev) && DIGEST.test(entry.prev)), entry, 'prev is not a digest');
  must(entry.job === null, entry, 'a job entry: this reader knows no jobs');
  checkChanges(entry);
  checkRequest(entry);
}
