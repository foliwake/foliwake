// The site setting `files`: turns data files on for the site (links to GeoJSON, MP3 and other data files, their
// companion files). Absent: the site behaves exactly as before, nothing about data files is looked up.
//
//   "files": { "allow": ["text"], "maxReleaseBytes": 52428800, "limits": { "audio": { "maxBytes": 104857600 } } }
//
// `allow` names the kinds (src/files/kinds.ts) a site must opt into; the others are on with the setting.
// `maxReleaseBytes` and each `limits.<kind>.maxBytes` are at most the installation's ceiling (file-limits.ts).
// `data` is the older name, kept as an alias while branches that use it move over: `allow` there lists extensions
// (`[".csv"]`), and it has no `limits`. A site sets one of the two.
import {
  type DataSettings,
  FILE_KINDS,
  allowableKinds,
  changedLimits,
  dataExtensionsOf,
  extensionsOf,
} from '../files/kinds.js';
import type { SourceData } from '../sources/data-digest.js';
import { DEFAULT_FILE_CEILINGS, type FileCeilings, type KindLimit, kindLimitOf } from '../files/size-limits.js';
import type { FileRules } from '../files/upload/catalog-files.js';
import { type RawFileLimits, bytesProblems, limitsProblems, siteBoundOf } from './file-limits.js';

/** `files` as written in the configuration file. */
export interface RawFilesSetting {
  /** The total size of the data files of one release; absent: 50 MB. */
  maxReleaseBytes?: number;
  /** Kinds the site opts into: `text` (CSV, JSON, text files). */
  allow?: string[];
  /** The site's size limit of each kind; absent: the registry's default. */
  limits?: RawFileLimits;
}

/** `data` (the alias) as written in the configuration file: `allow` lists extensions. */
export type RawDataSetting = Omit<RawFilesSetting, 'limits'>;

/** The two keys of a site entry this module reads. */
export interface RawFileKeys {
  files?: RawFilesSetting;
  data?: RawDataSetting;
}

export const DEFAULT_MAX_RELEASE_BYTES = 50 * 1024 * 1024;
const FILES_KEYS = ['maxReleaseBytes', 'allow', 'limits'];
const DATA_KEYS = ['maxReleaseBytes', 'allow'];

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The problems of a site entry's `files` or `data` (none when both are absent), under the installation's ceilings. */
export function fileSettingProblems(
  site: { files?: unknown; data?: unknown },
  ceilings: FileCeilings = DEFAULT_FILE_CEILINGS,
): string[] {
  if (site.files !== undefined && site.data !== undefined) {
    return ['set "files" or its old name "data", not both'];
  }
  const name = site.files === undefined ? 'data' : 'files';
  const value = site.files === undefined ? site.data : site.files;
  if (value === undefined) return [];
  if (!isObject(value)) return [`"${name}" must be an object, e.g. {} or {"maxReleaseBytes": 52428800}`];
  const keys = name === 'files' ? FILES_KEYS : DATA_KEYS;
  const problems = Object.keys(value)
    .filter((key) => !keys.includes(key))
    .map((key) => `unknown key "${name}.${key}" (known: ${keys.join(', ')})`);
  const releaseBound = { bytes: ceilings.maxReleaseBytes, named: "this installation's ceiling" };
  problems.push(...bytesProblems(`${name}.maxReleaseBytes`, value.maxReleaseBytes, releaseBound));
  const choices = name === 'files' ? allowableKindIds() : allowableExtensions();
  problems.push(...allowProblems(name, value.allow, choices));
  if (name === 'files') problems.push(...limitsProblems('files.limits', value.limits, siteBoundOf(ceilings)));
  return problems;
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
const allowableExtensions = (): string[] => allowableKinds().flatMap(extensionsOf);

/** The extensions `files.allow` opens: every extension of each named kind. */
function extensionsOfKinds(ids: readonly string[]): string[] {
  return allowableKinds()
    .filter((kind) => ids.includes(kind.id))
    .flatMap(extensionsOf);
}

/** Each kind's limit (images too) on a site with these `limits` under these ceilings. */
function limitsOf(limits: RawFileLimits | undefined, ceilings: FileCeilings): Record<string, KindLimit> {
  return Object.fromEntries(
    FILE_KINDS.map((kind) => [kind.id, kindLimitOf(kind, limits?.[kind.id]?.maxBytes, ceilings)]),
  );
}

/** The resolved setting of an entry the loader accepted; null when the site has neither key. */
export function resolveDataSettings(
  site: RawFileKeys,
  ceilings: FileCeilings = DEFAULT_FILE_CEILINGS,
): DataSettings | null {
  const value = site.files === undefined ? site.data : site.files;
  if (value === undefined) return null;
  const allow = site.files ? extensionsOfKinds(site.files.allow ?? []) : (value.allow ?? []);
  const maxReleaseBytes = Math.min(value.maxReleaseBytes ?? DEFAULT_MAX_RELEASE_BYTES, ceilings.maxReleaseBytes);
  const limits = limitsOf(site.files?.limits, ceilings);
  const settingName = site.files ? 'files' : 'data';
  const releaseCeilingBytes = ceilings.maxReleaseBytes;
  return { allow: [...new Set(allow)].sort(), maxReleaseBytes, limits, releaseCeilingBytes, settingName };
}

/**
 * What a site's source digests record of its data setting (src/sources/data-digest.ts): the extensions, and the
 * limits that differ from the defaults; absent without the setting.
 */
export function sourceDataOf(site: RawFileKeys, ceilings: FileCeilings): SourceData {
  const settings = resolveDataSettings(site, ceilings);
  if (!settings) return {};
  const limits = changedLimits(settings);
  return {
    dataExtensions: dataExtensionsOf(settings),
    ...(Object.keys(limits).length > 0 ? { dataLimits: limits } : {}),
  };
}

/** What a source plugin is told about data files (ReadPageRequest `dataExtensions`); absent without the setting. */
export function dataExtensionsOption(settings: DataSettings | null | undefined): { dataExtensions?: string[] } {
  return settings ? { dataExtensions: dataExtensionsOf(settings) } : {};
}

/**
 * What a sync is told about data files: the extensions (as plugins are) and each data kind's limit on the site,
 * which the engine holds acquired files and its sync render to; absent without the setting.
 */
export function dataSyncOptions(settings: DataSettings | null | undefined) {
  if (!settings) return {};
  return { dataExtensions: dataExtensionsOf(settings), ...(settings.limits ? { dataLimits: settings.limits } : {}) };
}

// Whether an installation's ceilings are the defaults (it names none).
const isDefaultCeilings = (ceilings: FileCeilings): boolean =>
  ceilings.maxReleaseBytes === DEFAULT_FILE_CEILINGS.maxReleaseBytes && Object.keys(ceilings.maxBytes).length === 0;

/**
 * The resolved site's `data` key, set only on a site with the setting, and `fileCeilings`, set only when the
 * installation names some: other sites keep their shape.
 */
export function dataSettingOf(site: RawFileKeys, ceilings: FileCeilings = DEFAULT_FILE_CEILINGS) {
  const data = resolveDataSettings(site, ceilings);
  const named = isDefaultCeilings(ceilings) ? {} : { fileCeilings: ceilings };
  return { ...(data === null ? {} : { data }), ...named };
}

/** What a resolved site and its installation say of the files the site takes, also without the setting. */
export const fileRulesOf = (site: { data?: DataSettings; fileCeilings?: FileCeilings }): FileRules => ({
  settings: site.data ?? null,
  ceilings: site.fileCeilings,
});
