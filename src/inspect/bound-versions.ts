// The media catalog in a release's records (docs/contracts/media-catalog.md §7.1): the item versions a page is bound to
// (`metadata.assets.versions`), each with its stored file, and the references its uses record holds. Both are read as
// what they are, records of another time: anything that no grammar allows is unreadable, never repeated.
import { bindingsOf } from '../bindings/records.js';
import { CATALOG_KINDS, isItemIdOf, nameOf } from '../catalog/index.js';
import { isAssetReference } from '../content/page-assets.js';
import type { KeyClass } from '../files/key-class.js';
import type { Channel, ContentEntry } from '../publish/records.js';
import { type Digest, digestBytes } from '../shared/canonical.js';
import { type TargetRef, originalTarget } from './keys.js';
import { membersOf } from './record-members.js';

/** A catalog version as a release bound it. */
export interface BoundItem {
  id: string;
  version: number;
  kind: string;
  /** The format of its file, without the dot. */
  ext: string;
  bytes: number;
}

/** One version an entry binds, and the file behind it: of a picture, always its private original. */
export interface BoundVersion {
  kind: 'version';
  item: BoundItem;
  original: TargetRef;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const HEX64 = /^[0-9a-f]{64}$/;
const NUMBER = /^[1-9]\d{0,14}$/;

/** `<item id>@<version>` of a site's own catalog; null for anything else. */
function readName(name: string): { id: string; version: number } | null {
  const [id, version, ...more] = name.split('@');
  if (!isItemIdOf('site', id) || version === undefined || !NUMBER.test(version) || more.length > 0) return null;
  return { id, version: Number(version) };
}

const isSize = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

interface FileOfKind {
  kind: string;
  ext: string;
  keyClass: KeyClass;
}

/** The kind of a file with the format and key class that kind has (contract §8); null when one of them is another. */
function fileOfKind({ kind, ext, class: keyClass }: Record<string, unknown>): FileOfKind | null {
  if (typeof kind !== 'string' || typeof ext !== 'string') return null;
  const known = CATALOG_KINDS.get(kind);
  if (known === undefined || !known.exts.includes(ext) || keyClass !== known.class) return null;
  return { kind, ext, keyClass: known.class };
}

/** One member of `metadata.assets.versions`; null when it cannot be read. */
export function boundVersion(name: string, value: unknown, channel: Channel): BoundVersion | null {
  const named = readName(name);
  if (named === null || !isObject(value)) return null;
  const { sha256, bytes } = value;
  const file = fileOfKind(value);
  if (file === null || typeof sha256 !== 'string' || !HEX64.test(sha256) || !isSize(bytes)) return null;
  const { kind, ext, keyClass } = file;
  const original = originalTarget(keyClass, `${sha256}.${ext}`, channel);
  return original === null ? null : { kind: 'version', item: { ...named, kind, ext, bytes }, original };
}

/** A reference as the author wrote it, and the version it was bound to. */
export interface Reference {
  as: string;
  to: string;
}

/** Whether `text` is a reference of a form pages may use (contract §6). */
const namesAnItem = (text: string): boolean => isAssetReference(text) && typeof nameOf(text) === 'object';

const isReference = (row: unknown): row is Reference =>
  isObject(row) && typeof row.as === 'string' && namesAnItem(row.as) && typeof row.to === 'string';

/** The references of a uses record; null when its bytes are not those of its name, or it is no such record. */
export function referencesIn({ body, value }: { body: Buffer; value: unknown }, digest: Digest): Reference[] | null {
  if (digestBytes(body) !== digest || !isObject(value) || value.schema !== 'asset-uses/1') return null;
  const { uses } = value;
  return Array.isArray(uses) && uses.every(isReference) ? uses : null;
}

/** The versions an entry binds, by the names its record gives them; null: it has no such list, and is damaged. */
function boundNames(entry: ContentEntry): Set<string> | null {
  const versions: unknown = bindingsOf(entry.metadata).assets?.versions;
  return isObject(versions) ? new Set(membersOf(versions)) : null;
}

/** Whether `digest` names the uses record of an entry's catalog pictures. */
export const usesRecordIs = (entry: ContentEntry, digest: string): boolean =>
  (bindingsOf(entry.metadata).assets as Record<string, unknown> | undefined)?.uses === digest;

/** Whether the references of a uses record bind exactly the versions its page is bound to (contract §7.1). */
export function bindsTheSame(entry: ContentEntry, references: readonly Reference[]): boolean {
  const bound = boundNames(entry);
  const used = new Set(references.map(({ to }) => to));
  return bound !== null && bound.size === used.size && [...used].every((name) => bound.has(name));
}
