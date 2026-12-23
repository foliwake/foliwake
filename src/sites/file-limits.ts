// The size settings of data files (src/files/size-limits.ts has the three layers): the installation's `files`
// at the top of the server's configuration file, which sets its ceilings,
//
//   "files": { "maxReleaseBytes": 1073741824, "limits": { "audio": { "maxBytes": 209715200 } } }
//
// and a site's `files.limits`, each kind's limit at most the installation's ceiling:
//
//   "files": { "limits": { "audio": { "maxBytes": 104857600 } } }
import { FILE_KINDS, type FileFormat, fileKindById } from '../files/kinds.js';
import { IMAGE_MAX_BYTES, WHOLE_VALIDATION_MAX, megabytes } from '../files/limits.js';
import { DEFAULT_FILE_CEILINGS, type FileCeilings, ceilingOf } from '../files/size-limits.js';

/** `files.limits` as written: a limit per kind id. */
export type RawFileLimits = Record<string, { maxBytes?: number }>;

/** The installation's `files` as written. */
export interface RawInstallationFiles {
  maxReleaseBytes?: number;
  limits?: RawFileLimits;
}

const INSTALLATION_KEYS = ['maxReleaseBytes', 'limits'];

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isBytes = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/** The most a setting may say, and how a message names that bound. */
export interface Bound {
  bytes: number;
  named: string;
}

/** The problem of a size setting: a whole number of bytes from 1 to the bound; none when it is absent. */
export function bytesProblems(name: string, value: unknown, bound: Bound): string[] {
  if (value === undefined || (isBytes(value) && value <= bound.bytes)) return [];
  const most = `${bound.bytes} (${megabytes(bound.bytes)}, ${bound.named})`;
  return [`"${name}" must be a whole number of bytes from 1 to ${most}`];
}

function kindLimitProblems(name: string, id: string, value: unknown, boundOf: (id: string) => Bound): string[] {
  const kind = fileKindById(id);
  const kinds = FILE_KINDS.map((each) => each.id).join(', ');
  if (kind === null) return [`"${name}" cannot name the kind "${id}" (kinds: ${kinds})`];
  if (!isObject(value)) return [`"${name}.${id}" must be an object, e.g. {"maxBytes": ${kind.maxBytes}}`];
  const unknown = Object.keys(value).filter((key) => key !== 'maxBytes');
  const unknownProblems = unknown.map((key) => `unknown key "${name}.${id}.${key}" (known: maxBytes)`);
  return [...unknownProblems, ...bytesProblems(`${name}.${id}.maxBytes`, value.maxBytes, boundOf(id))];
}

/** The problems of a `limits` object; `boundOf` is the most each kind's limit may say. */
export function limitsProblems(name: string, value: unknown, boundOf: (id: string) => Bound): string[] {
  if (value === undefined) return [];
  if (!isObject(value)) return [`"${name}" must be an object, e.g. {"audio": {"maxBytes": 104857600}}`];
  return Object.entries(value).flatMap(([id, limit]) => kindLimitProblems(name, id, limit, boundOf));
}

// An installation may set any ceiling, except above what a kind checked whole can read. An original's check holds the
// whole image to decode it (src/files/image-decode.ts), so its kind is bounded the same way.
function installationBoundOf(id: string): Bound {
  const kind = fileKindById(id);
  const readWhole = (format: FileFormat) => format.validate === 'whole' || kind?.keyClass === 'private';
  const checkedWhole = kind?.formats.some(readWhole) ?? false;
  if (checkedWhole) return { bytes: WHOLE_VALIDATION_MAX, named: 'what a check of the whole file reads' };
  return { bytes: Number.MAX_SAFE_INTEGER, named: 'no ceiling' };
}

/** The problems of the installation's `files` (none when it is absent). */
export function installationFileProblems(value: unknown): string[] {
  if (value === undefined) return [];
  if (!isObject(value)) return ['"files" must be an object, e.g. {"limits": {"audio": {"maxBytes": 209715200}}}'];
  const unknown = Object.keys(value).filter((key) => !INSTALLATION_KEYS.includes(key));
  const known = INSTALLATION_KEYS.join(', ');
  const unknownProblems = unknown.map((key) => `unknown key "files.${key}" (known: ${known})`);
  const noBound = { bytes: Number.MAX_SAFE_INTEGER, named: 'no ceiling' };
  const release = bytesProblems('files.maxReleaseBytes', value.maxReleaseBytes, noBound);
  const limits = limitsProblems('files.limits', value.limits, installationBoundOf);
  return [...unknownProblems, ...release, ...limits, ...imageFloorProblems(value.limits)];
}

// Images work on every site, with `files` or without (whose images get the default): an installation may raise the
// image ceiling, never lower it below the default, so that no site goes above its installation's ceiling.
function imageFloorProblems(limits: unknown): string[] {
  const image = isObject(limits) && isObject(limits.image) ? limits.image.maxBytes : undefined;
  if (!isBytes(image) || image >= IMAGE_MAX_BYTES) return [];
  const floor = `${IMAGE_MAX_BYTES} (${megabytes(IMAGE_MAX_BYTES)}, the default of every site's images)`;
  return [`"files.limits.image.maxBytes" of the installation cannot be below ${floor}`];
}

/** The installation's ceilings; the defaults when its `files` is absent or has problems (reported elsewhere). */
export function fileCeilingsOf(value: unknown): FileCeilings {
  if (value === undefined || installationFileProblems(value).length > 0) return DEFAULT_FILE_CEILINGS;
  const files = value as RawInstallationFiles;
  const limits = Object.entries(files.limits ?? {}).filter(([, limit]) => limit.maxBytes !== undefined);
  return {
    maxReleaseBytes: files.maxReleaseBytes ?? DEFAULT_FILE_CEILINGS.maxReleaseBytes,
    maxBytes: Object.fromEntries(limits.map(([id, limit]) => [id, limit.maxBytes as number])),
  };
}

/** The most a site's limit of a kind may say: the installation's ceiling. */
export function siteBoundOf(ceilings: FileCeilings) {
  return (id: string): Bound => {
    const kind = fileKindById(id);
    const bytes = kind === null ? 0 : ceilingOf(kind, ceilings);
    return { bytes, named: "this installation's ceiling" };
  };
}
