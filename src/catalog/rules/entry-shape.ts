// The shape checks of a catalog entry (docs/contracts/media-catalog.md §3, §4.1, §4.3): everything about an entry
// that does not depend on the state. Replay runs them on the whole entry, every change included, before it looks at
// any request record or expectation, so an entry this reader cannot read is never mistaken for a void one.
import type { CatalogEntry, CatalogScope } from '../journal/types.js';
import { CATALOG_KINDS, kindOfExt } from './kinds.js';
import {
  CatalogIntegrityError,
  digestOf,
  isCount,
  isDigest,
  isEpochId,
  isItemIdOf,
  isObject,
  isPath,
  isSha256,
  isString,
  isTime,
  sameKeys,
  scopeKind,
  shown,
  timeOfRequestId,
} from './values.js';

type Raw = Record<string | symbol, unknown>;

/** Where a problem is, for a record that is no entry (a request a writer sends); JSON has no symbol keys. */
const WHERE = Symbol('where');

const ENTRY_KEYS = ['changes', 'epoch', 'job', 'prev', 'request', 'schema', 'scope', 'seq'];
const REQUEST_KEYS = ['at', 'by', 'id', 'payload'];
const VERSION_KEYS = ['bytes', 'class', 'ext', 'sha256'];
const EDIT_KEYS = ['fields', 'tags', 'title'];

function must(condition: boolean, entry: Raw, problem: string): asserts condition {
  if (condition) return;
  const where = typeof entry[WHERE] === 'string' ? entry[WHERE] : `entry ${shown(entry.seq)}`;
  throw new CatalogIntegrityError(`${where}: ${problem}`);
}

function checkRequest(entry: Raw): void {
  const request = entry.request;
  must(sameKeys(request, REQUEST_KEYS), entry, 'the request is not {id, at, by, payload}');
  must(timeOfRequestId(request.id) !== null, entry, 'request.id is not rq_<time>_<12 characters>');
  must(isTime(request.at), entry, 'request.at is not a UTC time to the second');
  must(timeOfRequestId(request.id) === request.at, entry, 'request.at is not the time in the request id');
  must(isString(request.by) && request.by.length > 0, entry, 'request.by is not a principal');
  must(request.payload === digestOf(entry.changes, 'changes'), entry, 'the payload digest is not of its changes');
}

/** The fields of a version, and the class its extension's kind fixes (§4.1, §8). */
function checkVersionFields(entry: Raw, version: unknown): asserts version is Raw {
  must(sameKeys(version, VERSION_KEYS), entry, 'a version is not {sha256, ext, bytes, class}');
  must(isSha256(version.sha256), entry, 'a version has no sha256');
  must(isCount(version.bytes), entry, 'a version size is not a safe integer');
  must(isString(version.ext) && isString(version.class), entry, 'a version extension or class is not a text');
}

/** A version of `item.create`: of the item's own kind, in the class that kind fixes. */
function checkCreatedVersion(entry: Raw, version: unknown, kindId: string): void {
  checkVersionFields(entry, version);
  const kind = CATALOG_KINDS.get(kindId)!;
  must(kind.exts.includes(version.ext as string), entry, `${shown(version.ext)} is not a format of the kind ${kindId}`);
  must(version.class === kind.class, entry, `a version of the kind ${kindId} must be ${kind.class}`);
}

/** A version of `version.add`: its kind is the item's, so only the class its extension implies is checked here. */
function checkAddedVersion(entry: Raw, version: unknown): void {
  checkVersionFields(entry, version);
  const kindId = kindOfExt(version.ext as string);
  must(kindId !== undefined, entry, `${shown(version.ext)} is a format of no kind`);
  const kind = CATALOG_KINDS.get(kindId)!;
  must(version.class === kind.class, entry, `a version of the kind ${kindId} must be ${kind.class}`);
}

/** An item id of the entry's scope; a value that is not a string is never coerced into one. */
function checkItemId(entry: Raw, id: unknown): void {
  must(isItemIdOf(scopeKind(entry.scope)!, id), entry, `bad item id ${shown(id)}`);
}

function checkExpect(entry: Raw, expect: unknown): void {
  const ok = sameKeys(expect, ['rev']) && Number.isSafeInteger(expect.rev) && (expect.rev as number) >= 1;
  must(ok, entry, 'bad expect');
}

function checkAlt(entry: Raw, alt: unknown): void {
  if (isString(alt)) return;
  must(isObject(alt), entry, 'fields.alt is neither a text nor a map of texts');
  for (const text of Object.values(alt)) must(isString(text), entry, 'fields.alt holds a non-text');
}

function checkEdit(entry: Raw, set: unknown): void {
  must(isObject(set) && Object.keys(set).length > 0, entry, 'item.edit sets nothing');
  for (const key of Object.keys(set)) must(EDIT_KEYS.includes(key), entry, `set.${key}`);
  if ('title' in set) must(isString(set.title), entry, 'set.title is not a text');
  if ('tags' in set) {
    must(Array.isArray(set.tags), entry, 'set.tags is not a list');
    for (const tag of set.tags as unknown[]) must(isString(tag), entry, 'a tag is not a text');
  }
  if ('fields' in set) {
    must(sameKeys(set.fields, ['alt']), entry, 'set.fields holds a field this reader does not know');
    checkAlt(entry, set.fields.alt);
  }
}

function checkOpen(entry: Raw, change: Raw): void {
  const previousOk = change.previous === null || isEpochId(change.previous);
  must(previousOk, entry, 'epoch.open: bad previous epoch');
  must(isCount(change.last_seq), entry, 'epoch.open: last_seq is not a sequence');
  must(change.last_entry === null || isDigest(change.last_entry), entry, 'epoch.open: bad last_entry');
}

function checkCreate(entry: Raw, change: Raw): void {
  checkItemId(entry, change.item);
  must(isString(change.kind) && CATALOG_KINDS.has(change.kind), entry, 'item.create: unknown kind');
  must(isPath(change.path), entry, `item.create: bad path ${shown(change.path)}`);
  must(isString(change.title), entry, 'item.create: the title is not a text');
  checkCreatedVersion(entry, change.version, change.kind as string);
}

function checkAdd(entry: Raw, change: Raw): void {
  checkItemId(entry, change.item);
  checkExpect(entry, change.expect);
  checkAddedVersion(entry, change.version);
}

function checkItemEdit(entry: Raw, change: Raw): void {
  checkItemId(entry, change.item);
  checkExpect(entry, change.expect);
  checkEdit(entry, change.set);
}

function checkMove(entry: Raw, change: Raw): void {
  checkItemId(entry, change.item);
  checkExpect(entry, change.expect);
  must(isPath(change.to), entry, `item.move: bad path ${shown(change.to)}`);
}

interface ChangeShape {
  keys: readonly string[];
  check(entry: Raw, change: Raw): void;
}

/** The fields and checks of each change this reader knows (contract §4.1); a Map, so no inherited name matches. */
const CHANGE_SHAPES: ReadonlyMap<string, ChangeShape> = new Map([
  ['epoch.open', { keys: ['last_entry', 'last_seq', 'op', 'previous'], check: checkOpen }],
  ['item.create', { keys: ['item', 'kind', 'op', 'path', 'title', 'version'], check: checkCreate }],
  ['version.add', { keys: ['expect', 'item', 'op', 'version'], check: checkAdd }],
  ['item.edit', { keys: ['expect', 'item', 'op', 'set'], check: checkItemEdit }],
  ['item.move', { keys: ['expect', 'item', 'op', 'to'], check: checkMove }],
]);

function checkChange(entry: Raw, change: unknown): void {
  must(isObject(change) && isString(change.op), entry, 'a change has no op');
  const shape = CHANGE_SHAPES.get(change.op as string);
  must(shape !== undefined, entry, `a change this reader does not know: ${shown(change.op)}`);
  must(sameKeys(change, shape.keys), entry, `${change.op as string} has other fields than ${shape.keys.join(', ')}`);
  shape.check(entry, change);
}

/**
 * Fails unless `change` is a change of an item as a writer sends it in a request of `scope` (contract §3.3): exactly
 * the fields of its op, each of its type. `epoch.open` is written by the journal itself, never by a writer.
 */
export function checkItemChange(scope: CatalogScope, change: unknown, index: number): void {
  const request: Raw = { scope, [WHERE]: `change ${index + 1}` };
  must(!isObject(change) || change.op !== 'epoch.open', request, 'epoch.open is not a change of an item');
  checkChange(request, change);
}

/** An opening holds `epoch.open` and nothing else (contract §2.2). */
export function isOpening(entry: Pick<CatalogEntry, 'changes'>): boolean {
  return entry.changes.length === 1 && entry.changes[0]?.op === 'epoch.open';
}

function checkChanges(entry: Raw): void {
  const { changes } = entry;
  must(Array.isArray(changes) && changes.length > 0, entry, 'changes is not a list of changes');
  for (const change of changes) checkChange(entry, change);
  const opens = changes.some((change: Raw) => change.op === 'epoch.open');
  must(!opens || isOpening(entry as unknown as CatalogEntry), entry, 'epoch.open shares its entry with other changes');
}

/**
 * Fails unless the entry is well formed on its own: its fields, its request, its job and every change. Run before
 * the entry is compared with any state, so that nothing a reader cannot read hides behind a void reason.
 */
export function checkEntryShape(value: unknown): asserts value is CatalogEntry {
  const entry = (isObject(value) ? value : {}) as Raw;
  must(sameKeys(value, ENTRY_KEYS), entry, 'the entry has other fields than those of catalog-entry/1');
  must(entry.schema === 'catalog-entry/1', entry, 'unknown schema');
  must(scopeKind(entry.scope) !== null, entry, 'the scope is neither a site nor the library');
  must(isEpochId(entry.epoch), entry, 'bad epoch id');
  must(Number.isSafeInteger(entry.seq) && (entry.seq as number) >= 1, entry, 'seq is not a sequence number');
  must(entry.prev === null || isDigest(entry.prev), entry, 'prev is not a digest');
  must(entry.job === null, entry, 'a job entry: this reader knows no jobs');
  checkChanges(entry);
  checkRequest(entry);
}
