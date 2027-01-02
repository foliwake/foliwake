// The stored objects of a lookup for one handler (docs/contracts/releases-delivery.md §3.10): the history that proves
// a version was live, the version object and its files. Each is named by its digest, so what was read and checked once
// stays true: it is kept in memory beside the indexes, and requests that miss together share one read.
import { type LookupHistory, parseLookupHistory } from '@foliwake/release-formats/lookup-history';
import {
  type LookupFile,
  lookupFileKey,
  lookupHistoryKey,
  lookupMediaKeys,
  type LookupVersion,
  type LookupVersionId,
  lookupVersionKey,
  parseLookupFile,
  parseLookupVersion,
} from '@foliwake/release-formats/lookups';
import { type Digest, digestBytes } from '@foliwake/versioned-repository/canonical';
import type { SiteReleaseRecord } from '@foliwake/versioned-repository/foliwake-records';

import { memoryOfRecord } from './bounded-map.js';
import { Unavailable } from './errors.js';
import type { HandlerState } from './handler-state.js';
import type { IndexReadState } from './index-reads.js';
import { readObject, sharedRead } from './release-reads.js';

/** What one request asks of a history. */
export interface LookupPast {
  live: ReadonlySet<string>;
  withdrawn: ReadonlySet<string>;
}

/** A file as it is stored, and each of its records as it is answered. */
export interface LookupRecords {
  bytes: Buffer;
  records: ReadonlyMap<string, Buffer>;
  fields: readonly string[];
}

export type LookupObject =
  { past: LookupPast; collection: string } | { version: LookupVersion } | { file: LookupRecords };

/** A file is kept as its bytes, its keys and the text of each record: about three times its size. */
const MEMORY_PER_FILE_BYTE = 3;

interface Stored<T extends LookupObject> {
  key: string;
  digest: Digest;
  parse: (bytes: Buffer) => T | null;
  memoryOf?: (bytes: number) => number;
}

async function readAndKeep<T extends LookupObject>(state: IndexReadState, stored: Stored<T>): Promise<T> {
  const { key, digest, parse, memoryOf = memoryOfRecord } = stored;
  const result = await readObject(state, key);
  if (result.status !== 'ok') throw new Unavailable(`${key} is missing`);
  if (digestBytes(result.body) !== digest) throw new Unavailable(`${key} failed its digest check`);
  const value = parse(result.body);
  if (value === null) throw new Unavailable(`${key} is not in its format`);
  state.indexCache.set(key, value, memoryOf(result.body.length));
  return value;
}

/** The key says the kind, so a kept object of a key is always of the kind that is asked for. */
async function lookupObject<T extends LookupObject>(state: IndexReadState, stored: Stored<T>): Promise<T> {
  const kept = state.indexCache.get(stored.key);
  if (kept !== undefined) return kept as T;
  return sharedRead(state, stored.key, () => readAndKeep(state, stored));
}

const pastOf = ({ versions, withdrawn }: LookupHistory): LookupPast => ({
  live: new Set(versions.map((item) => item.version)),
  withdrawn: new Set(withdrawn.map((item) => item.version)),
});

export async function readLookupPast(state: IndexReadState, collection: string, digest: Digest): Promise<LookupPast> {
  const parse = (bytes: Buffer) => {
    const history = parseLookupHistory(bytes, collection);
    return history === null ? null : { past: pastOf(history), collection };
  };
  const key = lookupHistoryKey(digest);
  const kept = await lookupObject(state, { key, digest, parse });
  if (kept.collection === collection) return kept.past;
  throw new Unavailable(`${key} is the history of another collection`);
}

export async function readLookupVersion(state: IndexReadState, id: LookupVersionId): Promise<LookupVersion> {
  const parse = (bytes: Buffer) => {
    const version = parseLookupVersion(bytes);
    return version === null ? null : { version };
  };
  const digest: Digest = `sha256:${id.slice('cp_'.length)}`;
  return (await lookupObject(state, { key: lookupVersionKey(id), digest, parse })).version;
}

/** The public files of the pictures in the lookups of a release. A delivery with limits answers no lookups. */
export async function lookupMediaOf(
  state: IndexReadState & Pick<HandlerState, 'limits'>,
  { lookups = {} }: SiteReleaseRecord,
): Promise<string[]> {
  if (state.limits !== null) return [];
  const keys: string[] = [];
  for (const { version } of Object.values(lookups)) {
    if (version !== undefined) keys.push(...lookupMediaKeys((await readLookupVersion(state, version)).media));
  }
  return keys;
}

export async function readLookupFile(
  state: IndexReadState,
  file: LookupFile,
  fields: readonly string[],
): Promise<LookupRecords> {
  const { digest } = file;
  const parse = (bytes: Buffer) => {
    const records = parseLookupFile(bytes, file, fields);
    if (records === null) return null;
    const parts = new Map([...records].map(([key, text]) => [key, Buffer.from(text, 'utf8')]));
    return { file: { bytes, records: parts, fields } };
  };
  const memoryOf = (bytes: number) => bytes * MEMORY_PER_FILE_BYTE;
  const key = lookupFileKey(digest);
  const kept = (await lookupObject(state, { key, digest, parse, memoryOf })).file;
  const isAsListed = kept.bytes.length === file.bytes && kept.records.size === file.count;
  if (isAsListed && String(kept.fields) === String(fields)) return kept;
  throw new Unavailable(`${key} is not the file that the version lists`);
}
