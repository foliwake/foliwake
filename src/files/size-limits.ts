// Size limits of data files, in three layers:
//   1. the registry's default per kind (src/files/kinds.ts `maxBytes`): a site that sets nothing gets it;
//   2. the installation's ceiling per kind, its own `files` setting (src/sites/file-limits.ts), by default the
//      registry's `ceilingBytes`: no site can go above it;
//   3. the site's limit, `files.limits.<kind>.maxBytes` in its settings, changed with `foliwake site set`.
// The effective limit is the site's (or the default) held to the installation's ceiling. Delivery has its own
// safety limits apart from these (the Worker's 100 MiB per file, packages/origin): no setting changes them.
import type { DataSettings, FileKind, FileProblem } from './kinds.js';
import { megabytes } from './limits.js';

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

// How to get past the limit: raise it while the ceiling allows, otherwise make the file smaller.
function tooLargeFix(kind: FileKind, limit: KindLimit): string {
  if (limit.maxBytes >= limit.ceilingBytes) {
    return `${kind.tooLargeFix} This installation allows at most ${megabytes(limit.ceilingBytes)} per file.`;
  }
  const setting = `files.limits.${kind.id}.maxBytes`;
  const command = `\`foliwake site set ${setting} <bytes>\``;
  const raise = `raise "${setting}" up to ${limit.ceilingBytes} (${megabytes(limit.ceilingBytes)}): ${command}`;
  return `${kind.tooLargeFix} Or ${raise}, or set it in the project file.`;
}

/** The refusal of a file of `size` bytes over its kind's limit on this site. */
export function tooLargeProblem(kind: FileKind, limit: KindLimit, label: string, size: number): FileProblem {
  const ceiling = `the installation allows up to ${megabytes(limit.ceilingBytes)}`;
  const siteLimit = `this site's ${kind.id} limit is ${megabytes(limit.maxBytes)}; ${ceiling}`;
  const message = `${label} is ${megabytes(size)}, over the limit: ${siteLimit}.`;
  return { code: 'CONTENT_DATA_TOO_LARGE', message, fix: tooLargeFix(kind, limit) };
}
