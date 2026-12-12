// The site setting `data`: turns data files on for the site (links to GeoJSON and other data files, their
// companion files). Absent: the site behaves exactly as before, nothing about data is looked up.
//
//   "data": { "maxReleaseBytes": 52428800, "allow": [".csv"] }
import { type DataSettings, dataExtensionsOf } from '../files/handlers.js';
import { GENERIC_EXTENSIONS } from '../files/generic.js';

/** `data` as written in the configuration file. */
export interface RawDataSetting {
  /** The total size of the data files of one release; absent: 50 MB. */
  maxReleaseBytes?: number;
  /** Extra file types a page may link as data: some of `.csv`, `.json`, `.txt`. */
  allow?: string[];
}

export const DEFAULT_MAX_RELEASE_BYTES = 50 * 1024 * 1024;
const MAX_RELEASE_BYTES_CEILING = 1024 * 1024 * 1024;
const KEYS = ['maxReleaseBytes', 'allow'];

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The problems of a site entry's `data` (none when absent). */
export function dataSettingProblems(value: unknown): string[] {
  if (value === undefined) return [];
  if (!isObject(value)) return ['"data" must be an object, e.g. {} or {"maxReleaseBytes": 52428800}'];
  const problems = Object.keys(value)
    .filter((key) => !KEYS.includes(key))
    .map((key) => `unknown key "data.${key}" (known: ${KEYS.join(', ')})`);
  problems.push(...maxReleaseBytesProblems(value.maxReleaseBytes));
  problems.push(...allowProblems(value.allow));
  return problems;
}

function maxReleaseBytesProblems(value: unknown): string[] {
  if (value === undefined) return [];
  if (Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= MAX_RELEASE_BYTES_CEILING) return [];
  return [`"data.maxReleaseBytes" must be a whole number of bytes from 1 to ${MAX_RELEASE_BYTES_CEILING} (1 GB)`];
}

function allowProblems(value: unknown): string[] {
  if (value === undefined) return [];
  const known = GENERIC_EXTENSIONS.join(', ');
  if (!Array.isArray(value)) return [`"data.allow" must be a list of file extensions, some of: ${known}`];
  return value
    .filter((extension) => typeof extension !== 'string' || !GENERIC_EXTENSIONS.includes(extension))
    .map((extension) => `"data.allow" cannot name ${JSON.stringify(extension)}; it takes only: ${known}`);
}

/** The resolved setting of an entry the loader accepted; null when the site has none. */
export function resolveDataSettings(value: RawDataSetting | undefined): DataSettings | null {
  if (value === undefined) return null;
  const allow = [...new Set(value.allow ?? [])].sort();
  return { allow, maxReleaseBytes: value.maxReleaseBytes ?? DEFAULT_MAX_RELEASE_BYTES };
}

/** What a source plugin is told about data (ReadPageRequest `dataExtensions`); absent without the setting. */
export function dataExtensionsOption(settings: DataSettings | null | undefined): { dataExtensions?: string[] } {
  return settings ? { dataExtensions: dataExtensionsOf(settings) } : {};
}

/** The resolved site's `data` key: set only on a site with the setting (other sites keep their shape). */
export function dataSettingOf(value: RawDataSetting | undefined): { data?: DataSettings } {
  const data = resolveDataSettings(value);
  return data === null ? {} : { data };
}
