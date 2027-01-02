// The shape checks of a catalog entry (docs/contracts/media-catalog.md §3, §4.1, §4.3): everything about an entry
// that does not depend on the state. Replay runs them on the whole entry, every change included, before it looks at
// any request record or expectation, so an entry this reader cannot read is never mistaken for a void one.
//
// Entries have four schemas. The rules of each, its kinds included, are what they were when its first entry was
// written: whatever stops a reader there today stops it for ever. `catalog-entry/2` has the changes of `/1` with the
// same rules and adds to them, and so does each later one with those of the one before it.
import type { CatalogChange, CatalogEntry, CatalogScope, EntrySchema } from '../journal/types.js';
import { type CatalogKinds, KINDS_1, KINDS_2, KINDS_3, KINDS_4, kindOfExt } from './kinds.js';
import {
  CatalogIntegrityError,
  digestOf,
  isCount,
  isDigest,
  isEpochId,
  isItemIdOf,
  isObject,
  isOriginalExt,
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
const OPAQUE_VERSION_KEYS = [...VERSION_KEYS, 'original'];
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

/** Whether a version is of a kind that says which extension the author's file had. */
function isOpaque(version: unknown, kinds: CatalogKinds): boolean {
  const kindId = isObject(version) && isString(version.ext) ? kindOfExt(version.ext, kinds) : undefined;
  return kindId !== undefined && kinds.get(kindId)!.opaque === true;
}

function checkOpaqueFields(entry: Raw, version: unknown): asserts version is Raw {
  must(
    sameKeys(version, OPAQUE_VERSION_KEYS),
    entry,
    'a version of a file is not {sha256, ext, bytes, class, original}',
  );
  must(isOriginalExt(version.original), entry, `bad original extension ${shown(version.original)}`);
}

/** The fields of a version, each of its type (§4.1). */
function checkVersionFields(entry: Raw, version: unknown, kinds: CatalogKinds): asserts version is Raw {
  if (isOpaque(version, kinds)) checkOpaqueFields(entry, version);
  else must(sameKeys(version, VERSION_KEYS), entry, 'a version is not {sha256, ext, bytes, class}');
  must(isSha256(version.sha256), entry, 'a version has no sha256');
  must(isCount(version.bytes), entry, 'a version size is not a safe integer');
  must(isString(version.ext) && isString(version.class), entry, 'a version extension or class is not a text');
}

/** A version of `item.create`: of the item's own kind, in the class that kind fixes. */
function checkCreatedVersion(entry: Raw, version: unknown, kindId: string, kinds: CatalogKinds): void {
  checkVersionFields(entry, version, kinds);
  const kind = kinds.get(kindId)!;
  must(kind.exts.includes(version.ext as string), entry, `${shown(version.ext)} is not a format of the kind ${kindId}`);
  must(version.class === kind.class, entry, `a version of the kind ${kindId} must be ${kind.class}`);
}

/** A version of `version.add`: its kind is the item's, so only the class its extension implies is checked here. */
function checkAddedVersion(entry: Raw, version: unknown, kinds: CatalogKinds): void {
  checkVersionFields(entry, version, kinds);
  const kindId = kindOfExt(version.ext as string, kinds);
  must(kindId !== undefined, entry, `${shown(version.ext)} is a format of no kind`);
  const kind = kinds.get(kindId)!;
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

function checkCreate(entry: Raw, change: Raw, kinds: CatalogKinds): void {
  checkItemId(entry, change.item);
  must(isString(change.kind) && kinds.has(change.kind), entry, 'item.create: unknown kind');
  must(isPath(change.path), entry, `item.create: bad path ${shown(change.path)}`);
  must(isString(change.title), entry, 'item.create: the title is not a text');
  checkCreatedVersion(entry, change.version, change.kind as string, kinds);
}

function checkAdd(entry: Raw, change: Raw, kinds: CatalogKinds): void {
  checkItemId(entry, change.item);
  checkExpect(entry, change.expect);
  checkAddedVersion(entry, change.version, kinds);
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

/** `item.trash` and `item.restore`: the item and the revision the writer saw. */
function checkItemState(entry: Raw, change: Raw): void {
  checkItemId(entry, change.item);
  checkExpect(entry, change.expect);
}

interface ChangeShape {
  keys: readonly string[];
  check(entry: Raw, change: Raw, kinds: CatalogKinds): void;
}

/** What the entries of one schema may say: each change with its fields and checks, and the kinds of versions. */
interface Grammar {
  /** A Map, so no inherited name matches. */
  changes: ReadonlyMap<string, ChangeShape>;
  kinds: CatalogKinds;
}

const CHANGES_1: ReadonlyMap<string, ChangeShape> = new Map([
  ['epoch.open', { keys: ['last_entry', 'last_seq', 'op', 'previous'], check: checkOpen }],
  ['item.create', { keys: ['item', 'kind', 'op', 'path', 'title', 'version'], check: checkCreate }],
  ['version.add', { keys: ['expect', 'item', 'op', 'version'], check: checkAdd }],
  ['item.edit', { keys: ['expect', 'item', 'op', 'set'], check: checkItemEdit }],
  ['item.move', { keys: ['expect', 'item', 'op', 'to'], check: checkMove }],
]);

const ITEM_STATE_SHAPE: ChangeShape = { keys: ['expect', 'item', 'op'], check: checkItemState };

const GRAMMAR_1: Grammar = { changes: CHANGES_1, kinds: KINDS_1 };

const GRAMMAR_2: Grammar = {
  changes: new Map([...CHANGES_1, ['item.trash', ITEM_STATE_SHAPE], ['item.restore', ITEM_STATE_SHAPE]]),
  kinds: KINDS_2,
};

const GRAMMAR_3: Grammar = { changes: GRAMMAR_2.changes, kinds: KINDS_3 };

/** The latest grammar: what a writer may ask for. */
const GRAMMAR_4: Grammar = { changes: GRAMMAR_3.changes, kinds: KINDS_4 };

/** From the first schema to the latest; each has all that those before it have. */
const SCHEMAS: readonly (readonly [EntrySchema, Grammar])[] = [
  ['catalog-entry/1', GRAMMAR_1],
  ['catalog-entry/2', GRAMMAR_2],
  ['catalog-entry/3', GRAMMAR_3],
  ['catalog-entry/4', GRAMMAR_4],
];
const GRAMMARS: ReadonlyMap<unknown, Grammar> = new Map(SCHEMAS);

/** Whether a grammar has this change, which passed the checks of the latest: they agree on whatever both have. */
function hasChange({ changes, kinds }: Grammar, change: CatalogChange): boolean {
  if (!changes.has(change.op)) return false;
  return !('version' in change) || kindOfExt(change.version.ext, kinds) !== undefined;
}

/**
 * The schema of an entry with these changes: the first that can say them all (contract §3), by the changes alone and
 * never by what the items are. So one request has the same bytes whichever engine writes it, and a journal is read by
 * an older one until it holds what only a later schema can say.
 */
export function schemaOf(changes: readonly CatalogChange[]): EntrySchema {
  const first = SCHEMAS.find(([, grammar]) => changes.every((change) => hasChange(grammar, change)));
  if (first === undefined) throw new Error('No schema of entries has these changes');
  return first[0];
}

function checkChange(entry: Raw, change: unknown, { changes, kinds }: Grammar): void {
  must(isObject(change) && isString(change.op), entry, 'a change has no op');
  const shape = changes.get(change.op as string);
  must(shape !== undefined, entry, `a change this reader does not know: ${shown(change.op)}`);
  must(sameKeys(change, shape.keys), entry, `${change.op as string} has other fields than ${shape.keys.join(', ')}`);
  shape.check(entry, change, kinds);
}

/**
 * Fails unless `change` is a change of an item as a writer sends it in a request of `scope` (contract §3.3): exactly
 * the fields of its op, each of its type. `epoch.open` is written by the journal itself, never by a writer.
 */
export function checkItemChange(scope: CatalogScope, change: unknown, index: number): void {
  const request: Raw = { scope, [WHERE]: `change ${index + 1}` };
  must(!isObject(change) || change.op !== 'epoch.open', request, 'epoch.open is not a change of an item');
  checkChange(request, change, GRAMMAR_4);
}

/** An opening holds `epoch.open` and nothing else (contract §2.2). */
export function isOpening(entry: Pick<CatalogEntry, 'changes'>): boolean {
  return entry.changes.length === 1 && entry.changes[0]?.op === 'epoch.open';
}

function checkChanges(entry: Raw, grammar: Grammar): void {
  const { changes } = entry;
  must(Array.isArray(changes) && changes.length > 0, entry, 'changes is not a list of changes');
  for (const change of changes) checkChange(entry, change, grammar);
  const opens = changes.some((change: Raw) => change.op === 'epoch.open');
  must(!opens || isOpening(entry as unknown as CatalogEntry), entry, 'epoch.open shares its entry with other changes');
}

/**
 * Fails unless the entry is well formed on its own: its fields, its request, its job and every change. Run before
 * the entry is compared with any state, so that nothing a reader cannot read hides behind a void reason.
 */
export function checkEntryShape(value: unknown): asserts value is CatalogEntry {
  const entry = (isObject(value) ? value : {}) as Raw;
  must(sameKeys(value, ENTRY_KEYS), entry, 'the entry has other fields than those of catalog-entry');
  const grammar = GRAMMARS.get(entry.schema);
  must(grammar !== undefined, entry, 'unknown schema');
  must(scopeKind(entry.scope) !== null, entry, 'the scope is neither a site nor the library');
  must(isEpochId(entry.epoch), entry, 'bad epoch id');
  must(Number.isSafeInteger(entry.seq) && (entry.seq as number) >= 1, entry, 'seq is not a sequence number');
  must(entry.prev === null || isDigest(entry.prev), entry, 'prev is not a digest');
  must(entry.job === null, entry, 'a job entry: this reader knows no jobs');
  checkChanges(entry, grammar);
  checkRequest(entry);
}
