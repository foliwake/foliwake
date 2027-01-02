// The stored objects of a lookup, the public part of a collection (docs/contracts/releases-delivery.md §3.10): the file
// of one language and scope, served as it is stored, and the version object that lists them. Both are written once and
// named by their digests, so equal content has one version. The history is in lookup-history.ts.
import { canonicalBytes, canonicalValueJson, digestBytes, hexOf } from '@foliwake/versioned-repository/canonical';
import type { Digest } from '@foliwake/versioned-repository/canonical';

import { digestOr, exactMembers, isCount, jsonOf, sortedTexts } from './lookup-checks.js';
import { type LookupMedia, parseLookupMedia } from './lookup-pictures.js';

export * from './lookup-pictures.js';

export const LOOKUP_VERSION_SCHEMA = 'lookup-version/1';
export const LOOKUP_TYPE = 'application/json';

export const LOOKUP_LIMITS = Object.freeze({
  fileBytes: 5 * 1024 * 1024,
  files: 64,
  keys: 100,
  versions: 5_000,
  versionsWarning: 4_000,
});

/** A record's key and scope: both are segments of an address. */
export const LOOKUP_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const LOOKUP_LANGUAGE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

export type LookupVersionId = `cp_${string}`;
const VERSION_ID = /^cp_[0-9a-f]{64}$/;

export const isLookupVersionId = (value: unknown): value is LookupVersionId =>
  typeof value === 'string' && VERSION_ID.test(value);

/** Shared by both channels, like media: a preview writes the objects that a publication names again. */
export const lookupFileKey = (digest: Digest): string => `lookups/files/sha256/${hexOf(digest)}`;
export const lookupVersionKey = (id: LookupVersionId): string => `lookups/versions/${id.slice('cp_'.length)}.json`;
export const lookupHistoryKey = (digest: Digest): string => `lookups/history/sha256/${hexOf(digest)}`;

export interface LookupRecord {
  key: string;
  /** The same fields in every record; null where a record has no value. */
  fields: Readonly<Record<string, unknown>>;
}

/** The records of one language and scope, sorted by key. `scope`: null for a collection without scopes. */
export interface LookupPart {
  language: string;
  scope: string | null;
  records: readonly LookupRecord[];
}

/** One file of a version object. */
export interface LookupFile {
  language: string;
  scope: string | null;
  digest: Digest;
  bytes: number;
  count: number;
}

export interface LookupVersion {
  schema: typeof LOOKUP_VERSION_SCHEMA;
  fields: string[];
  defaultLanguage: string;
  scoped: boolean;
  files: LookupFile[];
  /** The pictures its records show, by their names in the source. */
  media: LookupMedia[];
}

export interface BuiltLookup {
  id: LookupVersionId;
  version: LookupVersion;
  versionBytes: Buffer;
  files: { digest: Digest; bytes: Buffer }[];
}

/** Why a lookup cannot be built: a limit, or nothing to show. The message is for the site's owner. */
export class LookupRefused extends Error {}

const placeOf = ({ language, scope }: Pick<LookupFile, 'language' | 'scope'>) =>
  scope === null ? language : `${language}/${scope}`;

/** What stands before and after the records of a list, which are separated by commas. */
export function lookupFrame({ language, scope }: Pick<LookupPart, 'language' | 'scope'>): [string, string] {
  return [`{"language":${JSON.stringify(language)},"records":[`, `],"scope":${JSON.stringify(scope)}}`];
}

function fileOf(part: LookupPart): { entry: LookupFile; bytes: Buffer } {
  const { language, scope, records } = part;
  const texts = records.map(({ fields, key }) => canonicalValueJson({ fields, key }));
  const [before, after] = lookupFrame(part);
  const bytes = Buffer.from(`${before}${texts.join(',')}${after}`, 'utf8');
  if (bytes.length > LOOKUP_LIMITS.fileBytes) {
    const limit = `a file of one language and scope has at most ${LOOKUP_LIMITS.fileBytes} bytes`;
    throw new LookupRefused(`${placeOf(part)} has ${bytes.length} bytes, and ${limit}`);
  }
  return { entry: { language, scope, digest: digestBytes(bytes), bytes: bytes.length, count: records.length }, bytes };
}

/**
 * The objects of a version. `parts`: sorted by language, then scope, each language with the same scopes. `media`: the
 * pictures in them, sorted by their names.
 */
export function buildLookup(
  parts: readonly LookupPart[],
  defaultLanguage: string,
  media: readonly LookupMedia[] = [],
): BuiltLookup {
  const first = parts.find((part) => part.records.length > 0)?.records[0];
  if (first === undefined) throw new LookupRefused('it has no records, and a lookup needs at least one');
  if (parts.length > LOOKUP_LIMITS.files) {
    const limit = `at most ${LOOKUP_LIMITS.files} are allowed`;
    throw new LookupRefused(`its languages times its scopes are ${parts.length} files, and ${limit}`);
  }
  const files = parts.map(fileOf);
  const version: LookupVersion = {
    schema: LOOKUP_VERSION_SCHEMA,
    fields: Object.keys(first.fields).sort(),
    defaultLanguage,
    scoped: parts[0]!.scope !== null,
    files: files.map(({ entry }) => entry),
    media: [...media],
  };
  const versionBytes = canonicalBytes(version);
  const id: LookupVersionId = `cp_${hexOf(digestBytes(versionBytes))}`;
  return { id, version, versionBytes, files: files.map(({ entry, bytes }) => ({ digest: entry.digest, bytes })) };
}

function parsedFile(value: unknown): LookupFile | null {
  const file = exactMembers(value, ['bytes', 'count', 'digest', 'language', 'scope']);
  if (file === null) return null;
  const { bytes, count, language, scope } = file;
  const digest = digestOr(file.digest);
  const isPlace =
    typeof language === 'string' &&
    LOOKUP_LANGUAGE.test(language) &&
    (scope === null || (typeof scope === 'string' && LOOKUP_NAME.test(scope)));
  if (!isPlace || digest === null || !isCount(count)) return null;
  if (!isCount(bytes) || bytes > LOOKUP_LIMITS.fileBytes) return null;
  return { language, scope: scope as string | null, digest, bytes, count };
}

/** Sorted, each place once, and every language with the same scopes. */
function areWholeFiles(files: readonly LookupFile[], scoped: boolean): boolean {
  const languages = new Set(files.map((file) => file.language));
  const scopes = new Set(files.map((file) => file.scope));
  const isSorted = files.every((file, i) => {
    const before = files[i - 1];
    if (before === undefined || before.language < file.language) return true;
    return before.language === file.language && before.scope !== null && before.scope < file.scope!;
  });
  return isSorted && files.length === languages.size * scopes.size && scopes.has(null) === !scoped;
}

/** A stored version object, or null when its bytes are not one. Whoever reads it has checked its digest. */
export function parseLookupVersion(bytes: Uint8Array): LookupVersion | null {
  const value = exactMembers(jsonOf(bytes), ['defaultLanguage', 'fields', 'files', 'media', 'schema', 'scoped']);
  if (value === null || value.schema !== LOOKUP_VERSION_SCHEMA || typeof value.scoped !== 'boolean') return null;
  const fields = sortedTexts(value.fields);
  const media = parseLookupMedia(value.media);
  if (fields === null || fields.length === 0 || media === null) return null;
  if (!Array.isArray(value.files) || value.files.length === 0 || value.files.length > LOOKUP_LIMITS.files) return null;
  const files = value.files.map(parsedFile);
  if (files.includes(null) || !areWholeFiles(files as LookupFile[], value.scoped)) return null;
  const { defaultLanguage, scoped } = value;
  if (!files.some((file) => file!.language === defaultLanguage)) return null;
  const list = files as LookupFile[];
  return {
    schema: LOOKUP_VERSION_SCHEMA,
    fields,
    defaultLanguage: defaultLanguage as string,
    scoped,
    files: list,
    media,
  };
}

/**
 * The records of a stored file by key, each as the text of its answer; null when the bytes are not the file that the
 * version lists. A field that the version does not name refuses the whole file.
 */
export function parseLookupFile(
  bytes: Uint8Array,
  file: LookupFile,
  fields: readonly string[],
): ReadonlyMap<string, string> | null {
  if (bytes.length !== file.bytes) return null;
  const value = exactMembers(jsonOf(bytes), ['language', 'records', 'scope']);
  if (value === null || value.language !== file.language || value.scope !== file.scope) return null;
  if (!Array.isArray(value.records) || value.records.length !== file.count) return null;
  const records = new Map<string, string>();
  let previous = '';
  for (const item of value.records as unknown[]) {
    const record = exactMembers(item, ['fields', 'key']);
    if (record === null || exactMembers(record.fields, fields) === null) return null;
    const { key } = record;
    if (typeof key !== 'string' || !LOOKUP_NAME.test(key) || key <= previous) return null;
    records.set(key, canonicalValueJson(record));
    previous = key;
  }
  return records;
}

/** What the current address of a lookup says of its version. */
export function lookupSummary(id: LookupVersionId, { defaultLanguage, fields, files, scoped }: LookupVersion) {
  const ofDefault = files.filter((file) => file.language === defaultLanguage);
  return {
    count: ofDefault.reduce((sum, file) => sum + file.count, 0),
    defaultLanguage,
    fields,
    languages: [...new Set(files.map((file) => file.language))],
    scopes: scoped ? ofDefault.map((file) => file.scope!) : null,
    version: id,
  };
}
