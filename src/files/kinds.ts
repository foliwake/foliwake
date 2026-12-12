// The kinds registry: every kind of data file a page may link, one entry each in FILE_KINDS (its extensions,
// size limit, media type, check of the bytes and whether a site must allow it). Check, sync, preview, publish,
// `foliwake dev` and the plugin helpers look kinds up here only: a new kind is one more entry.
// Only a site with the `files` setting has any (src/sites/file-settings.ts); without it nothing is looked up.
import { DATA_FILE_TYPES } from '@foliwake/release-formats/data-files';

import { audioKind } from './audio.js';
import { geojsonKind } from './geojson.js';
import { textKind } from './text.js';

export { COMPANION_MAX_BYTES, GEOJSON_MAX_BYTES } from './limits.js';

export type FileKindId = 'geojson' | 'audio' | 'text';

/** Why a data file's bytes are refused: a stable code, a plain message and how to fix it. */
export interface FileProblem {
  code: 'CONTENT_DATA_INVALID' | 'CONTENT_DATA_TOO_LARGE';
  message: string;
  fix: string;
}

/** What a kind's check found: the bytes are fine (with their feature count, GeoJSON), or why not. */
export type FileCheck = { ok: true; features?: number } | ({ ok: false } & FileProblem);

/** One entry of the registry. */
export interface FileKind {
  readonly id: FileKindId;
  /** Lowercase, with the dot; each has a media type in DATA_FILE_TYPES (@foliwake/release-formats). */
  readonly extensions: readonly string[];
  readonly maxBytes: number;
  /** `always`: every site with `files` takes it; `allow`: only a site that lists it in `files.allow`. */
  readonly availability: 'always' | 'allow';
  /** How a message names one file of the kind: "a GeoJSON file". */
  readonly noun: string;
  /** The fix of a file over `maxBytes`. */
  readonly tooLargeFix: string;
  /** Pure: no I/O. `label` names the file in a message (the reference as the author wrote it). */
  validate(bytes: Uint8Array, label: string): FileCheck;
}

/** The registry, in lookup order. An extension belongs to exactly one kind. */
export const FILE_KINDS: readonly FileKind[] = Object.freeze([geojsonKind, audioKind, textKind]);

/** The site's `files` setting, resolved (src/sites/file-settings.ts). */
export interface DataSettings {
  /** The extensions of `allow` kinds this site takes (from `files.allow`), sorted. */
  allow: readonly string[];
  /** The total size of the data files of one release (enforced when a release is made). */
  maxReleaseBytes: number;
}

/** The media type a data file of this extension is stored and served with. */
export function fileContentType(extension: string): string {
  return DATA_FILE_TYPES[extension] ?? 'application/octet-stream';
}

/** The kind an extension (lowercase, with the dot) belongs to on any site, or null. */
export function kindForAny(extension: string): FileKind | null {
  return FILE_KINDS.find((kind) => kind.extensions.includes(extension)) ?? null;
}

/** The kind of an extension on a site with these settings; null without the setting or when it does not take it. */
export function kindFor(extension: string, settings: DataSettings | null): FileKind | null {
  if (settings === null) return null;
  const kind = kindForAny(extension);
  if (kind === null) return null;
  return kind.availability === 'always' || settings.allow.includes(extension) ? kind : null;
}

/** The kinds a site must name in `files.allow` before its pages may link them. */
export function allowableKinds(): FileKind[] {
  return FILE_KINDS.filter((kind) => kind.availability === 'allow');
}

/** Settings that take exactly these extensions (what a source plugin is told), for the lexical path rules. */
export function dataSettingsOfExtensions(extensions: readonly string[]): DataSettings {
  const allow = extensions.filter((extension) => kindForAny(extension)?.availability === 'allow');
  return { allow: [...allow].sort(), maxReleaseBytes: Number.MAX_SAFE_INTEGER };
}

/** Every extension a data link may end with on a site with these settings, sorted. */
export function dataExtensionsOf(settings: DataSettings): string[] {
  const always = FILE_KINDS.filter((kind) => kind.availability === 'always').flatMap((kind) => kind.extensions);
  return [...new Set([...always, ...settings.allow])].sort();
}

/**
 * What a page cache's context records of the files setting (src/content/page-cache.ts): the extensions a data
 * link may end with, so turning files on or off, or changing `files.allow`, starts a new cache. `{}` without the
 * setting, so the context of a site without data files is serialized as before.
 */
export function dataCacheContext(settings: DataSettings | null | undefined): { data?: string[] } {
  return settings ? { data: dataExtensionsOf(settings) } : {};
}
