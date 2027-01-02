// The kinds registry: one entry per kind in FILE_KINDS. A kind is policy (its default size limit and ceiling,
// whether a site must allow it, how it is delivered); a format is what the bytes are (an extension, its true
// aliases, a media type and a check). Check, sync, preview, publish, `foliwake dev` and the plugin helpers look
// kinds up here only: a new kind is one more entry. The registry's own rules are in registry-rules.ts.
//
// `image`: images of pages keep their pipeline (src/media), and no lookup of data files returns it; an image uploaded
// as an original is of the `private` key class (key-class.ts) and is checked by decoding it whole (image.ts).
// Only a site with the `files` setting has data files (src/sites/file-settings.ts); without it nothing is looked up.
import { type DataFileDelivery, DATA_FILE_TYPES } from '@foliwake/release-formats/data-files';

import { audioKind } from './audio.js';
import type { ByteReader, CheckedFormat } from './byte-reader.js';
import type { ByteSource } from './byte-source.js';
import { geojsonKind } from './geojson.js';
import { imageKind } from './image.js';
import { indexedKind } from './indexed.js';
import type { KeyClass } from './key-class.js';
import { assertRegistry } from './registry-rules.js';
import type { FileFacts } from './facts.js';
import type { KindLimit } from './size-limits.js';
import { textKind } from './text.js';
import { videoKind } from './video.js';

export { COMPANION_MAX_BYTES, GEOJSON_MAX_BYTES } from './limits.js';

export type FileKindId = 'geojson' | 'audio' | 'text' | 'indexed' | 'video' | 'image';

/** Why a data file's bytes are refused: a stable code, a plain message and how to fix it. */
export interface FileProblem {
  code: 'CONTENT_DATA_INVALID' | 'CONTENT_DATA_TOO_LARGE' | 'CONTENT_DATA_UNCHECKED' | 'FILE_ORIGINAL_ANIMATED';
  message: string;
  fix: string;
}

/**
 * What a format's check found: the bytes are fine (with their feature count, GeoJSON, or the facts they fix, an
 * image's dimensions), or why not.
 */
export type FileCheck = { ok: true; features?: number; facts?: FileFacts } | ({ ok: false } & FileProblem);

/** One format of a kind: what the bytes are. */
export interface FileFormat extends CheckedFormat {
  /** Canonical, lowercase, with the dot: the extension the stored key keeps. */
  readonly ext: string;
  /** A limit of the format itself, on every site, when it is lower than that of its kind. */
  readonly maxBytes?: number;
  /** True aliases only, folded to `ext` (`.jpeg` → `.jpg`). */
  readonly aliases?: readonly string[];
  /** For a data file: the type of the shared table (@foliwake/release-formats/data-files), which origins serve. */
  readonly contentType: string;
  /** Pure: reads only what `validate` says. `label` names the file in a message (the link as written). */
  check(read: ByteReader, label: string): FileCheck;
  /** Only a `stream` format: the check of the whole file, in pieces; a thread runs it (check-pool/). */
  checkWhole?(source: ByteSource, label: string): Promise<FileCheck>;
}

/** One entry of the registry: policy. */
export interface FileKind {
  readonly id: FileKindId;
  readonly formats: readonly FileFormat[];
  /** The limit of a site that sets none (`files.limits.<kind>.maxBytes`). */
  readonly maxBytes: number;
  /** The default ceiling of an installation (its own `files.limits`), which bounds every site's limit. */
  readonly ceilingBytes: number;
  /** `always`: every site with `files` takes it; `allow`: only a site that lists it in `files.allow`. */
  readonly availability: 'always' | 'allow';
  /** The media catalog takes the kind only on such a site too; absent: the catalog of every site takes it. */
  readonly isAskedOfCatalog?: true;
  /** Where the kind's bytes are stored (key-class.ts): `media` is delivered by origins, `private` never. */
  readonly keyClass: KeyClass;
  /** How a stored file of the kind is delivered; the shared table carries it to the origins. */
  readonly delivery: DataFileDelivery;
  /** `image`: the kind's files are re-encoded into variants by the image pipeline; never a data file. */
  readonly variants?: 'image';
  /** How a message names one file of the kind: "a GeoJSON file". */
  readonly noun: string;
  /** The fix of a file over its limit when the limit cannot be raised. */
  readonly tooLargeFix: string;
}

/** The registry, in lookup order. An extension or alias belongs to exactly one format of one kind. */
export const FILE_KINDS: readonly FileKind[] = Object.freeze([
  geojsonKind,
  audioKind,
  textKind,
  indexedKind,
  videoKind,
  imageKind,
]);
assertRegistry(FILE_KINDS);

/** The kinds a page may link as data files: every kind without image variants. */
export const DATA_KINDS: readonly FileKind[] = Object.freeze(FILE_KINDS.filter((kind) => !kind.variants));

/** The site's `files` setting, resolved (src/sites/file-settings.ts). */
export interface DataSettings {
  /** The extensions of `allow` kinds this site takes (from `files.allow`), sorted. */
  allow: readonly string[];
  /** The total size of the data files of one release (enforced when a release is made). */
  maxReleaseBytes: number;
  /** The size limit of each kind (images too), by kind id; absent: the registry's defaults and ceilings. */
  limits?: Readonly<Record<string, KindLimit>>;
  /** The installation's ceiling of `maxReleaseBytes`; absent: the default ceiling. */
  releaseCeilingBytes?: number;
  /** `data`: the site uses the older name of `files`, which takes no `limits`. */
  settingName?: 'files' | 'data';
  /**
   * Content-root-relative paths of collection inputs (structured-content.md §5.3): private tables a page may not
   * link as data files (CONTENT_DATA_IS_COLLECTION_INPUT); absent: none.
   */
  reserved?: readonly string[];
  /** Content-root-relative roots occupied by document collections. */
  reservedRoots?: readonly string[];
}

/** Every extension of a kind: each format's own, then its aliases. */
export function extensionsOf(kind: FileKind): string[] {
  return kind.formats.flatMap((format) => [format.ext, ...(format.aliases ?? [])]);
}

/** The format of a kind an extension (lowercase, with the dot) names, an alias too; null when none. */
export function formatOf(kind: FileKind, extension: string): FileFormat | null {
  return kind.formats.find((format) => format.ext === extension || format.aliases?.includes(extension)) ?? null;
}

/** The kind with this id, image included; null for an unknown id. */
export function fileKindById(id: string): FileKind | null {
  return FILE_KINDS.find((kind) => kind.id === id) ?? null;
}

/** The data kind an extension (lowercase, with the dot) belongs to on any site, or null. */
export function kindForAny(extension: string): FileKind | null {
  return DATA_KINDS.find((kind) => formatOf(kind, extension) !== null) ?? null;
}

/** The private kind an extension (lowercase, with the dot) belongs to: an image original; null for any other. */
export function originalKindFor(extension: string): FileKind | null {
  const isPrivate = (kind: FileKind) => kind.keyClass === 'private' && formatOf(kind, extension) !== null;
  return FILE_KINDS.find(isPrivate) ?? null;
}

/** The format of any kind, image included, that an extension names: what the check thread checks by. */
export function checkedFormatOf(extension: string): FileFormat | null {
  for (const kind of FILE_KINDS) {
    const format = formatOf(kind, extension);
    if (format) return format;
  }
  return null;
}

/** The kind of an extension on a site with these settings; null without the setting or when it does not take it. */
export function kindFor(extension: string, settings: DataSettings | null): FileKind | null {
  if (settings === null) return null;
  const kind = kindForAny(extension);
  if (kind === null) return null;
  return kind.availability === 'always' || settings.allow.includes(extension) ? kind : null;
}

/** The extension a data file of this extension is stored under, without the dot: its format's own. */
export function storedExtOf(extension: string): string {
  const kind = kindForAny(extension);
  const format = kind && formatOf(kind, extension);
  return (format?.ext ?? extension).slice(1);
}

/** The media type a data file of this extension is stored and served with. */
export function fileContentType(extension: string): string {
  const kind = kindForAny(extension);
  const format = kind && formatOf(kind, extension);
  return format?.contentType ?? DATA_FILE_TYPES[extension] ?? 'application/octet-stream';
}

/** The kinds a browser's own player plays. */
const PLAYED_KINDS: ReadonlySet<FileKindId> = new Set(['audio', 'video']);

/** The media type a player is told of a file with this extension; null for one that is no recording and no video. */
export function playedTypeOf(extension: string): string | null {
  const kind = kindForAny(extension);
  return kind !== null && PLAYED_KINDS.has(kind.id) ? (formatOf(kind, extension)?.contentType ?? null) : null;
}

/** The kinds a site must name in `files.allow` before its pages may link them. */
export function allowableKinds(): FileKind[] {
  return DATA_KINDS.filter((kind) => kind.availability === 'allow');
}

/** Settings that take exactly these extensions (what a source plugin is told), for the lexical path rules. */
export function dataSettingsOfExtensions(extensions: readonly string[]): DataSettings {
  const allow = extensions.filter((extension) => kindForAny(extension)?.availability === 'allow');
  return { allow: [...allow].sort(), maxReleaseBytes: Number.MAX_SAFE_INTEGER };
}

/** Every extension a data link may end with on a site with these settings, sorted. */
export function dataExtensionsOf(settings: DataSettings): string[] {
  const always = DATA_KINDS.filter((kind) => kind.availability === 'always').flatMap(extensionsOf);
  return [...new Set([...always, ...settings.allow])].sort();
}

/** The limits that differ from the registry's defaults (images too), by kind id; empty when all are the defaults. */
export function changedLimits(settings: DataSettings): Record<string, number> {
  const changed = FILE_KINDS.filter((kind) => {
    const limit = settings.limits?.[kind.id];
    return limit !== undefined && limit.maxBytes !== kind.maxBytes;
  });
  return Object.fromEntries(changed.map((kind) => [kind.id, settings.limits?.[kind.id]?.maxBytes ?? kind.maxBytes]));
}

/**
 * What a page cache's context records of the files setting (src/content/page-cache.ts): the extensions a data
 * link may end with, and the limits that differ from the defaults, so turning files on or off, changing
 * `files.allow` or a limit starts a new cache. `{}` without the setting, and no `limits` while every limit is the
 * default, so the context of a site without the new keys is serialized as before.
 */
export function dataCacheContext(settings: DataSettings | null | undefined) {
  if (!settings) return {};
  const limits = changedLimits(settings);
  const reserved = settings.reserved && settings.reserved.length > 0 ? { reserved: [...settings.reserved].sort() } : {};
  const reservedRoots = settings.reservedRoots?.length ? { reservedRoots: [...settings.reservedRoots].sort() } : {};
  return {
    data: dataExtensionsOf(settings),
    ...(Object.keys(limits).length > 0 ? { limits } : {}),
    ...reserved,
    ...reservedRoots,
  };
}
