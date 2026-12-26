// The media catalog in a release's records (docs/contracts/media-catalog.md §7.1): the item versions a page is bound to
// (`metadata.assets.versions`), each with its stored file, and the references its uses record holds. Both are read as
// what they are, records of another time: anything that no grammar allows is unreadable, never repeated.
import { isItemIdOf } from '../catalog/rules/values.js';
import type { Channel } from '../publish/records.js';
import { type Digest, digestBytes } from '../shared/canonical.js';
import { type TargetRef, originalTarget } from './keys.js';

/** A catalog version as a release bound it. */
export interface BoundItem {
  id: string;
  version: number;
  kind: string;
  /** The format of its file, without the dot. */
  ext: string;
  bytes: number;
}

/** One version an entry binds, and the file behind it: a private original, or a delivered file. */
export interface BoundVersion {
  kind: 'version';
  item: BoundItem;
  original: TargetRef;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const HEX64 = /^[0-9a-f]{64}$/;
const NUMBER = /^[1-9]\d{0,14}$/;
const WORD = /^[a-z][a-z0-9-]{0,31}$/;

/** `<item id>@<version>` of a site's own catalog; null for anything else. */
function readName(name: string): { id: string; version: number } | null {
  const [id, version, ...more] = name.split('@');
  if (!isItemIdOf('site', id) || version === undefined || !NUMBER.test(version) || more.length > 0) return null;
  return { id, version: Number(version) };
}

const isSize = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** One member of `metadata.assets.versions`; null when it cannot be read. */
export function boundVersion(name: string, value: unknown, channel: Channel): BoundVersion | null {
  const named = readName(name);
  if (named === null || !isObject(value)) return null;
  const { sha256, ext, kind, bytes, class: keyClass } = value;
  if (typeof sha256 !== 'string' || !HEX64.test(sha256) || typeof ext !== 'string') return null;
  if (typeof kind !== 'string' || !WORD.test(kind) || !isSize(bytes)) return null;
  if (keyClass !== 'private' && keyClass !== 'media') return null;
  const original = originalTarget(keyClass, `${sha256}.${ext}`, channel);
  return original === null ? null : { kind: 'version', item: { ...named, kind, ext, bytes }, original };
}

/** A reference as the author wrote it, and the version it was bound to. */
export interface Reference {
  as: string;
  to: string;
}

const isReference = (row: unknown): row is Reference =>
  isObject(row) && typeof row.as === 'string' && typeof row.to === 'string';

/** The references of a uses record; null when its bytes are not those of its name, or it is no such record. */
export function referencesIn({ body, value }: { body: Buffer; value: unknown }, digest: Digest): Reference[] | null {
  if (digestBytes(body) !== digest || !isObject(value) || value.schema !== 'asset-uses/1') return null;
  const { uses } = value;
  return Array.isArray(uses) && uses.every(isReference) ? uses : null;
}
