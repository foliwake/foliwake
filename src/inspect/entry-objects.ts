// What one content entry names in storage, validated: its body, its preview Markdown, its listed media with the role
// the records give each key, and its uses records. The one reading of an entry, shared by the graph sources and the
// retention scan, so a node and the reason it is kept can never disagree.
//
// An entry, and each thing it names, is known or unreadable; an unreadable one is always said, never left out. The
// walks are generators that yield after every unit of record data, also for units that name nothing, so whoever runs
// them can count and stop the work anywhere inside a large entry. Each walk is linear in the entry.
//
// Roles come from the records only. A listed key that `metadata.files` describes is a data file or a companion; an
// SVG is the file of a catalog picture when the entry binds a version with this very file, and a reference image
// otherwise; any other listed image is an image copy. The records do not say which copies were made from one source
// image, nor tell a raster reference image from a copy.
import { rightProblem } from '@foliwake/release-formats/readers-setting';
import { bindingsOf } from '../bindings/records.js';
import { isValidId } from '../content/paths.js';
import { type Channel, type ContentEntry, channelPrefix } from '../publish/records.js';
import { type BoundVersion, boundVersion } from './bound-versions.js';
import { INSPECTED_DOMAINS, type TargetRef, parsePublicObject, usesTarget } from './keys.js';
import type { ObjectRole } from './graph-model.js';
import { membersOf } from './record-members.js';

/** One object an entry names. */
export interface EntryObject {
  kind: 'object';
  role: ObjectRole;
  target: TargetRef;
  /** The source name of a data file or companion. */
  name: string | null;
  /** For a companion: the key of the data file it was prepared for. */
  companionOf: string | null;
}

/**
 * One unit of a walk over an entry. `unreadable`: the entry names something here that no grammar allows.
 * `inconsistent`: it describes a file it does not list. `work`: a unit that names nothing.
 */
export type EntryPart =
  EntryObject | BoundVersion | { kind: 'unreadable' } | { kind: 'inconsistent' } | { kind: 'work' };

const UNREADABLE: EntryPart = Object.freeze({ kind: 'unreadable' });
const INCONSISTENT: EntryPart = Object.freeze({ kind: 'inconsistent' });
const WORK: EntryPart = Object.freeze({ kind: 'work' });

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const HEX64 = /^[0-9a-f]{64}$/;

export const isDigest = (value: unknown): value is string => typeof value === 'string' && DIGEST.test(value);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A value of a content release's `entries`. An unreadable one may still say whose it is. */
export type EntryRead = { status: 'known'; entry: ContentEntry } | { status: 'unreadable'; pageId: string | null };

const isTitle = (value: unknown): boolean => value === undefined || value === null || typeof value === 'string';

/** The other version of a page with closed blocks; absent on every other page. */
const isFullVersion = (value: unknown): boolean =>
  value === undefined || (isObject(value) && rightProblem(value.right) === null && isDigest(value.body));

/** Whether the fields an inspection reads have their types; what they name is checked where it is walked. */
function isShaped(entry: Record<string, unknown>): boolean {
  return (
    typeof entry.body === 'string' &&
    isFullVersion(entry.full) &&
    Array.isArray(entry.media) &&
    isDigest(entry.source_digest) &&
    isObject(entry.metadata) &&
    isTitle(entry.metadata.title)
  );
}

export function readEntry(value: unknown): EntryRead {
  const entry = isObject(value) ? value : {};
  const pageId = typeof entry.page_id === 'string' && isValidId(entry.page_id) ? entry.page_id : null;
  if (pageId === null || !isShaped(entry)) return { status: 'unreadable', pageId };
  return { status: 'known', entry: value as ContentEntry };
}

/** One row of `metadata.files`: a data file, or a companion of one. */
interface FileFact {
  name: string;
  /** For a companion: the stored name of its data file. */
  companionOf: string | null;
}

/** The rows by the stored name (`<sha256>.<ext>`) they describe: several source files may hold the same bytes. */
type FileFacts = Map<string, FileFact[]>;

function addFact(facts: FileFacts, stored: string, fact: FileFact): void {
  const known = facts.get(stored);
  if (known === undefined) facts.set(stored, [fact]);
  else known.push(fact);
}

function storedNameOf(file: unknown): string | null {
  if (!isObject(file) || typeof file.sha256 !== 'string' || typeof file.ext !== 'string') return null;
  return HEX64.test(file.sha256) ? `${file.sha256}.${file.ext}` : null;
}

function* companionFacts(companions: unknown, companionOf: string, facts: FileFacts): Iterable<EntryPart> {
  if (companions === undefined) return;
  if (!Array.isArray(companions)) return yield UNREADABLE;
  for (const companion of companions as unknown[]) {
    const stored = storedNameOf(companion);
    const name = isObject(companion) ? companion.name : null;
    if (stored === null || typeof name !== 'string') {
      yield UNREADABLE;
      continue;
    }
    addFact(facts, stored, { name, companionOf });
    yield WORK;
  }
}

function* fileFacts(files: unknown, facts: FileFacts): Iterable<EntryPart> {
  if (files === undefined) return;
  if (!isObject(files)) return yield UNREADABLE;
  for (const name of membersOf(files)) {
    const file = files[name];
    const stored = storedNameOf(file);
    if (stored === null) {
      yield UNREADABLE;
      continue;
    }
    addFact(facts, stored, { name, companionOf: null });
    yield WORK;
    yield* companionFacts((file as Record<string, unknown>).companions, stored, facts);
  }
}

const mediaName = (key: string): string => key.slice(key.lastIndexOf('/') + 1);

/** The listed key of each stored name; needed only where file facts must find their keys. */
function* listedNames(media: readonly unknown[], listed: Map<string, string>): Iterable<EntryPart> {
  for (const key of media) {
    if (typeof key === 'string') listed.set(mediaName(key), key);
    yield WORK;
  }
}

/**
 * The stored names of the files of the catalog versions that the entry binds: a page shows the very file of an SVG.
 * A version that cannot be read is said by `boundRecords`.
 */
function* boundNames(entry: ContentEntry, bound: Set<string>): Iterable<EntryPart> {
  const versions: unknown = entry.metadata.assets?.versions;
  if (!isObject(versions)) return;
  for (const name of membersOf(versions)) {
    const stored = storedNameOf(versions[name]);
    if (stored !== null) bound.add(stored);
    yield WORK;
  }
}

/** What a listed image is that no file fact describes. */
function imageRole(key: string, bound: ReadonlySet<string>): ObjectRole {
  const isFromCode = key.endsWith('.svg') && !bound.has(mediaName(key));
  return isFromCode ? 'reference-image' : 'image-copy';
}

const plain = (role: ObjectRole, target: TargetRef): EntryObject => ({
  kind: 'object',
  role,
  target,
  name: null,
  companionOf: null,
});

function* filesOf(target: TargetRef, files: readonly FileFact[], listed: Map<string, string>): Iterable<EntryPart> {
  for (const { name, companionOf } of files) {
    const role = companionOf === null ? 'data-file' : 'companion';
    yield { kind: 'object', role, target, name, companionOf: listed.get(companionOf ?? '') ?? null };
  }
}

function* mediaObjects(entry: ContentEntry, channel: Channel): Iterable<EntryPart> {
  const facts: FileFacts = new Map();
  yield* fileFacts(entry.metadata.files, facts);
  const listed = new Map<string, string>();
  if (facts.size > 0) yield* listedNames(entry.media, listed);
  const bound = new Set<string>();
  yield* boundNames(entry, bound);
  const seen = new Set<string>();
  for (const key of entry.media as readonly unknown[]) {
    const target = parsePublicObject(key, channel);
    if (target?.kind !== 'media') {
      yield UNREADABLE;
      continue;
    }
    const again = seen.has(target.key);
    seen.add(target.key);
    const files = facts.get(mediaName(target.key));
    if (again) yield WORK;
    else if (files === undefined) yield plain(imageRole(target.key, bound), target);
    else yield* filesOf(target, files, listed);
  }
  for (const stored of facts.keys()) yield listed.has(stored) ? WORK : INCONSISTENT;
}

/** The object of a digest in a namespace of the channel. */
function digestObject(role: 'body' | 'markdown', space: string, digest: unknown, channel: Channel): EntryPart {
  if (!isDigest(digest)) return UNREADABLE;
  const target = parsePublicObject(`${channelPrefix(channel)}${space}/${digest.replace(':', '/')}`, channel);
  return target === null ? UNREADABLE : plain(role, target);
}

/**
 * Every object an entry names in the storage of its channel, one unit at a time. That an object is named says nothing
 * of who may read it: the full body of a page with closed blocks is one of them, and has no address of its own.
 */
export function* storedObjects(entry: ContentEntry, channel: Channel): Iterable<EntryPart> {
  yield digestObject('body', 'blobs', entry.body, channel);
  if (entry.full !== undefined) yield digestObject('body', 'blobs', entry.full.body, channel);
  if (entry.markdown !== undefined) yield digestObject('markdown', 'markdown', entry.markdown, channel);
  yield* mediaObjects(entry, channel);
}

/** The catalog versions `metadata.assets` binds, each with its file. */
function* catalogVersions(versions: unknown, channel: Channel): Iterable<EntryPart> {
  if (!isObject(versions)) return yield UNREADABLE;
  for (const name of membersOf(versions)) yield boundVersion(name, versions[name], channel) ?? UNREADABLE;
}

/** What an entry's bindings name: the uses record of each domain, and the versions of catalog items. */
export function* boundRecords(entry: ContentEntry, channel: Channel): Iterable<EntryPart> {
  const bindings = bindingsOf(entry.metadata) as Record<string, unknown>;
  for (const domain of INSPECTED_DOMAINS) {
    const binding = bindings[domain];
    if (binding === undefined) continue;
    const target = usesTarget(domain, isObject(binding) ? binding.uses : null);
    yield target === null ? UNREADABLE : plain('uses', target);
    if (domain === 'assets' && isObject(binding)) yield* catalogVersions(binding.versions, channel);
  }
}
