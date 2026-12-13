// Size limits of data files, in three layers:
//   1. the registry's default per kind (src/files/kinds.ts `maxBytes`): a site that sets nothing gets it;
//   2. the installation's ceiling per kind, its own `files` setting (src/sites/file-limits.ts), by default the
//      registry's `ceilingBytes`: no site can go above it;
//   3. the site's limit, `files.limits.<kind>.maxBytes` in its settings, changed with `foliwake site set`.
// The effective limit is the site's (or the default) held to the installation's ceiling. Delivery has its own
// safety limits apart from these (a Worker host's ceiling, 100 MiB per file unless its deployment sets
// `MAX_ASSET_BYTES`, packages/origin): no file setting changes them.
import type { DataSettings, FileKind, FileProblem } from './kinds.js';
import { IMAGE_MAX_BYTES, megabytes } from './limits.js';

/** One kind's limit on one site. */
export interface KindLimit {
  /** The effective limit: the site's (or the default), at most the ceiling. */
  maxBytes: number;
  /** What the site set (`files.limits.<kind>.maxBytes`); null: the registry's default. */
  siteMaxBytes: number | null;
  /** The installation's ceiling for the kind. */
  ceilingBytes: number;
}

/** The installation's ceilings: of a release's data files, and of each data kind's files. */
export interface FileCeilings {
  maxReleaseBytes: number;
  /** By kind id; a kind not named has the registry's `ceilingBytes`. */
  maxBytes: Readonly<Record<string, number>>;
}

/** The default ceiling of `files.maxReleaseBytes`. */
export const DEFAULT_RELEASE_CEILING_BYTES = 1024 * 1024 * 1024;

/** The ceilings of an installation that sets none. */
export const DEFAULT_FILE_CEILINGS: FileCeilings = Object.freeze({
  maxReleaseBytes: DEFAULT_RELEASE_CEILING_BYTES,
  maxBytes: Object.freeze({}),
});

/** The installation's ceiling of one kind. */
export function ceilingOf(kind: FileKind, ceilings: FileCeilings): number {
  return ceilings.maxBytes[kind.id] ?? kind.ceilingBytes;
}

/** One kind's limit on a site that set `siteMaxBytes` (or nothing) under these ceilings. */
export function kindLimitOf(kind: FileKind, siteMaxBytes: number | undefined, ceilings: FileCeilings): KindLimit {
  const ceilingBytes = ceilingOf(kind, ceilings);
  const wanted = siteMaxBytes ?? kind.maxBytes;
  return { maxBytes: Math.min(wanted, ceilingBytes), siteMaxBytes: siteMaxBytes ?? null, ceilingBytes };
}

/** One kind's limit on a site with these settings. */
export function limitOf(kind: FileKind, settings: Pick<DataSettings, 'limits'>): KindLimit {
  return settings.limits?.[kind.id] ?? kindLimitOf(kind, undefined, DEFAULT_FILE_CEILINGS);
}

/**
 * The image pipeline's limits on a site with these settings (src/media MediaLimits): `maxBytes` only when the site's
 * image limit differs from the default, so a site without one creates its provider exactly as before.
 */
export function imageLimitsOf(settings: Pick<DataSettings, 'limits'> | null | undefined): { maxBytes?: number } {
  const limit = settings?.limits?.image;
  return limit && limit.maxBytes !== IMAGE_MAX_BYTES ? { maxBytes: limit.maxBytes } : {};
}

/** A size for a message: readable and exact, `20 MB (20971520 bytes)`. */
export function sizeText(bytes: number): string {
  return `${megabytes(bytes)} (${bytes} bytes)`;
}

/** How a site raises a setting of `files` up to `ceiling`: the old name `data` takes no limits, so it is renamed. */
export function raiseText(settings: Pick<DataSettings, 'settingName'>, setting: string, ceiling: number): string {
  const command = `\`foliwake site set ${setting} <bytes>\``;
  const raise = `raise "${setting}" up to ${sizeText(ceiling)}: ${command}, or in the project file`;
  if (settings.settingName !== 'data') return raise;
  return `rename the site's "data" setting to "files" (its "allow" then names kinds, e.g. ["text"]), then ${raise}`;
}

// How to get past the limit: raise it while the ceiling allows, otherwise make the file smaller.
function tooLargeFix(kind: FileKind, limit: KindLimit, settings: Pick<DataSettings, 'settingName'>): string {
  if (limit.maxBytes >= limit.ceilingBytes) {
    return `${kind.tooLargeFix} This installation allows at most ${sizeText(limit.ceilingBytes)} per file.`;
  }
  return `${kind.tooLargeFix} Or ${raiseText(settings, `files.limits.${kind.id}.maxBytes`, limit.ceilingBytes)}.`;
}

type LimitSettings = Pick<DataSettings, 'limits' | 'settingName'>;

/** The refusal of a file of `size` bytes over its kind's limit on a site with these settings. */
export function tooLargeProblem(kind: FileKind, settings: LimitSettings, label: string, size: number): FileProblem {
  const limit = limitOf(kind, settings);
  const ceiling = `the installation allows up to ${megabytes(limit.ceilingBytes)}`;
  const siteLimit = `this site's ${kind.id} limit is ${sizeText(limit.maxBytes)}; ${ceiling}`;
  const message = `${label} is ${sizeText(size)}, over the limit: ${siteLimit}.`;
  return { code: 'CONTENT_DATA_TOO_LARGE', message, fix: tooLargeFix(kind, limit, settings) };
}
