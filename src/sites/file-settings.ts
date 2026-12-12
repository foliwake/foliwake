// The site setting `files`: turns data files on for the site (links to GeoJSON, MP3 and other data files, their
// companion files). Absent: the site behaves exactly as before, nothing about data files is looked up.
//
//   "files": { "allow": ["text"], "maxReleaseBytes": 52428800 }
//
// `allow` names the kinds (src/files/kinds.ts) a site must opt into; the others are on with the setting.
// `data` is the older name, kept as an alias while branches that use it move over: `allow` there lists extensions
// (`[".csv"]`). A site sets one of the two.
import { type DataSettings, allowableKinds, dataExtensionsOf } from '../files/kinds.js';

/** `files` as written in the configuration file. */
export interface RawFilesSetting {
  /** The total size of the data files of one release; absent: 50 MB. */
  maxReleaseBytes?: number;
  /** Kinds the site opts into: `text` (CSV, JSON, text files). */
  allow?: string[];
}

/** `data` (the alias) as written in the configuration file: `allow` lists extensions. */
export type RawDataSetting = RawFilesSetting;

/** The two keys of a site entry this module reads. */
export interface RawFileKeys {
  files?: RawFilesSetting;
  data?: RawDataSetting;
}

export const DEFAULT_MAX_RELEASE_BYTES = 50 * 1024 * 1024;
const MAX_RELEASE_BYTES_CEILING = 1024 * 1024 * 1024;
const KEYS = ['maxReleaseBytes', 'allow'];

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The problems of a site entry's `files` or `data` (none when both are absent). */
export function fileSettingProblems(site: { files?: unknown; data?: unknown }): string[] {
  if (site.files !== undefined && site.data !== undefined) {
    return ['set "files" or its old name "data", not both'];
  }
  const name = site.files === undefined ? 'data' : 'files';
  const value = site.files === undefined ? site.data : site.files;
  if (value === undefined) return [];
  if (!isObject(value)) return [`"${name}" must be an object, e.g. {} or {"maxReleaseBytes": 52428800}`];
  const problems = Object.keys(value)
    .filter((key) => !KEYS.includes(key))
    .map((key) => `unknown key "${name}.${key}" (known: ${KEYS.join(', ')})`);
  problems.push(...maxReleaseBytesProblems(name, value.maxReleaseBytes));
  const choices = name === 'files' ? allowableKindIds() : allowableExtensions();
  problems.push(...allowProblems(name, value.allow, choices));
  return problems;
}

function maxReleaseBytesProblems(name: string, value: unknown): string[] {
  if (value === undefined) return [];
  if (Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= MAX_RELEASE_BYTES_CEILING) {
    return [];
  }
  return [`"${name}.maxReleaseBytes" must be a whole number of bytes from 1 to ${MAX_RELEASE_BYTES_CEILING} (1 GB)`];
}

function allowProblems(name: string, value: unknown, choices: readonly string[]): string[] {
  if (value === undefined) return [];
  const known = choices.join(', ');
  if (!Array.isArray(value)) return [`"${name}.allow" must be a list, some of: ${known}`];
  return value
    .filter((item) => typeof item !== 'string' || !choices.includes(item))
    .map((item) => `"${name}.allow" cannot name ${JSON.stringify(item)}; it takes only: ${known}`);
}

const allowableKindIds = (): string[] => allowableKinds().map((kind) => kind.id);
const allowableExtensions = (): string[] => allowableKinds().flatMap((kind) => kind.extensions);

/** The extensions `files.allow` opens: every extension of each named kind. */
function extensionsOfKinds(ids: readonly string[]): string[] {
  return allowableKinds()
    .filter((kind) => ids.includes(kind.id))
    .flatMap((kind) => kind.extensions);
}

/** The resolved setting of an entry the loader accepted; null when the site has neither key. */
export function resolveDataSettings(site: RawFileKeys): DataSettings | null {
  const value = site.files === undefined ? site.data : site.files;
  if (value === undefined) return null;
  const allow = site.files ? extensionsOfKinds(site.files.allow ?? []) : (value.allow ?? []);
  return { allow: [...new Set(allow)].sort(), maxReleaseBytes: value.maxReleaseBytes ?? DEFAULT_MAX_RELEASE_BYTES };
}

/** What a source plugin is told about data files (ReadPageRequest `dataExtensions`); absent without the setting. */
export function dataExtensionsOption(settings: DataSettings | null | undefined): { dataExtensions?: string[] } {
  return settings ? { dataExtensions: dataExtensionsOf(settings) } : {};
}

/** The resolved site's `data` key: set only on a site with the setting (other sites keep their shape). */
export function dataSettingOf(site: RawFileKeys): { data?: DataSettings } {
  const data = resolveDataSettings(site);
  return data === null ? {} : { data };
}
