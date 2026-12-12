// File handlers: which local files a page may link as data, their size limit, their content type and the check of
// their bytes. A shared engine layer: a source only hands over bytes. Only a site with the `data` setting has any
// (src/sites/data-settings.ts); without it no handler is ever looked up.
import { audioHandler } from './audio.js';
import { genericHandler } from './generic.js';
import { geojsonHandler } from './geojson.js';

export { COMPANION_MAX_BYTES, GEOJSON_MAX_BYTES } from './limits.js';

export type FileKind = 'image' | 'geojson' | 'audio' | 'generic';

/** Why a data file's bytes are refused: a stable code, a plain message and how to fix it. */
export interface FileProblem {
  code: 'CONTENT_DATA_INVALID' | 'CONTENT_DATA_TOO_LARGE';
  message: string;
  fix: string;
}

/** What a handler's check found: the bytes are fine (with their feature count, GeoJSON), or why not. */
export type FileCheck = { ok: true; features?: number } | ({ ok: false } & FileProblem);

export interface FileHandler {
  readonly kind: FileKind;
  /** Lowercase, with the dot. */
  readonly extensions: readonly string[];
  readonly maxBytes: number;
  /** What a reader of the file is told in the link and in the response. */
  contentTypeOf(extension: string): string;
  /** Pure: no I/O. `label` names the file in a message (the reference as the author wrote it). */
  validate(bytes: Uint8Array, label: string): FileCheck;
}

/** The site's `data` setting, resolved (src/sites/data-settings.ts). */
export interface DataSettings {
  /** Extra extensions the `generic` handler takes on this site (from GENERIC_EXTENSIONS). */
  allow: readonly string[];
  /** The total size of the data files of one release (enforced when a release is made). */
  maxReleaseBytes: number;
}

/** The handler of a lowercase extension (with the dot); null without the setting or when no handler takes it. */
export function handlerFor(extension: string, settings: DataSettings | null): FileHandler | null {
  if (settings === null) return null;
  if (geojsonHandler.extensions.includes(extension)) return geojsonHandler;
  if (audioHandler.extensions.includes(extension)) return audioHandler;
  if (settings.allow.includes(extension) && genericHandler.extensions.includes(extension)) return genericHandler;
  return null;
}

/** The handler of an extension on a site that allows every generic type (what a file may be at all). */
export function handlerForAny(extension: string): FileHandler | null {
  return handlerFor(extension, { allow: genericHandler.extensions, maxReleaseBytes: Number.MAX_SAFE_INTEGER });
}

/** Settings that take exactly these extensions (what a source plugin is told), for the lexical path rules. */
export function dataSettingsOfExtensions(extensions: readonly string[]): DataSettings {
  const allow = extensions.filter((extension) => genericHandler.extensions.includes(extension));
  return { allow, maxReleaseBytes: Number.MAX_SAFE_INTEGER };
}

/** Every extension a data link may end with on a site with these settings, sorted. */
export function dataExtensionsOf(settings: DataSettings): string[] {
  return [...new Set([...geojsonHandler.extensions, ...audioHandler.extensions, ...settings.allow])].sort();
}

/**
 * What a page cache's context records of the data setting (src/content/page-cache.ts): the extensions a data link
 * may end with, so turning data on or off, or changing `data.allow`, starts a new cache. `{}` without the setting,
 * so the context of a site without data is serialized as before.
 */
export function dataCacheContext(settings: DataSettings | null | undefined): { data?: string[] } {
  return settings ? { data: dataExtensionsOf(settings) } : {};
}
