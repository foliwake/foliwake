// Collection lookup releases have their own heads. They do not add routes to page releases or use page bindings.
import { canonicalJsonBytes, type JsonValue } from '@foliwake/indexed-file';
import { type Digest, bytesDigest, COLLECTION_ROWS_BYTES, digestOf } from '@foliwake/tabular-core';
import {
  putImmutable,
  readBounded,
  type Store,
  StoreError,
  type StoreToken,
} from '@foliwake/versioned-repository/store';
import { SITE_ID } from '../sites/config-types.js';

export const COLLECTION_NAME = /^[a-z][a-z0-9-]{0,31}$/;
export const LOOKUP_LANGUAGE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
export const LOOKUP_FIELD = /^[a-z][a-z0-9_]{0,31}$/;
export const LOOKUP_RELEASE = /^clr_[0-9a-f]{64}$/;
const PROJECTION_VERSION = /^cp_[0-9a-f]{64}$/;
const SHA256 = /^sha256:[0-9a-f]{64}$/;
const RECORD_BYTES = 512 * 1024;
const MAX_HISTORY = 1_000;
const JSON_TYPE = 'application/json';

export type CollectionChannel = 'live' | 'preview';
export type CollectionReleaseId = `clr_${string}`;
export type PublicVersion = `cp_${string}`;

export interface Artifact {
  digest: Digest;
  bytes: number;
}

export interface PublicCollection {
  version: PublicVersion;
  fields: string[];
  defaultLanguage: string;
  scoped: boolean;
  artifacts: Record<string, Artifact>;
}

export type ReleasedCollections = Record<string, PublicCollection>;

interface ReleaseRecord {
  schema: 'collection-release/1';
  site: string;
  channel: CollectionChannel;
  generation: number;
  parent: CollectionReleaseId | null;
  collections: ReleasedCollections;
  reviewed?: CollectionReleaseId;
  rollbackTo?: CollectionReleaseId;
}

interface RefRecord {
  schema: 'collection-ref/1';
  site: string;
  channel: CollectionChannel;
  generation: number;
  release: CollectionReleaseId;
}

type LookupProblem = 'invalid' | 'missing' | 'conflict' | 'damaged' | 'limit';

export class CollectionLookupError extends Error {
  constructor(
    readonly code: LookupProblem,
    message: string,
  ) {
    super(message);
  }
}

export function objectOf(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isScope(value: unknown): value is string {
  return typeof value === 'string' && Buffer.byteLength(value) <= 256 && !/[\u0000-\u001f\u007f]/.test(value);
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}

function isReleaseId(value: unknown): value is CollectionReleaseId {
  return matches(value, LOOKUP_RELEASE);
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function damaged(): never {
  throw new CollectionLookupError('damaged', 'A collection release could not be verified.');
}

function artifactOf(value: unknown): value is Artifact {
  return (
    objectOf(value) && matches(value.digest, SHA256) && positive(value.bytes) && value.bytes <= COLLECTION_ROWS_BYTES
  );
}

export function projectionVersion(fields: Omit<PublicCollection, 'version'>): PublicVersion {
  return `cp_${digestOf(fields).slice(7)}`;
}

function publicCollection(value: unknown): value is PublicCollection {
  if (
    !objectOf(value) ||
    !matches(value.version, PROJECTION_VERSION) ||
    typeof value.scoped !== 'boolean' ||
    !Array.isArray(value.fields) ||
    value.fields.length === 0 ||
    value.fields.length > 64 ||
    !value.fields.every((field) => matches(field, LOOKUP_FIELD)) ||
    new Set(value.fields).size !== value.fields.length ||
    !objectOf(value.artifacts) ||
    !matches(value.defaultLanguage, LOOKUP_LANGUAGE) ||
    !Object.hasOwn(value.artifacts, value.defaultLanguage)
  )
    return false;
  const entries = Object.entries(value.artifacts);
  if (
    entries.length > 32 ||
    entries.some(([language, artifact]) => !matches(language, LOOKUP_LANGUAGE) || !artifactOf(artifact))
  )
    return false;
  const { version, ...fields } = value as unknown as PublicCollection;
  return projectionVersion(fields) === version;
}

const jsonValue = (value: unknown): JsonValue => value as JsonValue;

async function jsonAt(store: Store, key: string, maxBytes: number, signal: AbortSignal) {
  const result = await readBounded(store, key, maxBytes, { signal });
  if (result.status === 'missing') return null;
  if (result.status !== 'ok') damaged();
  try {
    return { value: JSON.parse(result.body.toString('utf8')) as unknown, bytes: result.body, token: result.token };
  } catch {
    return damaged();
  }
}

type Head = { value: RefRecord; token: StoreToken | null } | null;

/** Ties all keys and channel records to one configured site. No request string becomes a bucket or path. */
class ReleaseStorage {
  private readonly base: string;

  constructor(
    private readonly store: Store,
    private readonly site: string,
  ) {
    if (!matches(site, SITE_ID)) throw new CollectionLookupError('invalid', 'Invalid collection release site.');
    this.base = `collections/releases/v1/${site}`;
  }

  private refKey(channel: CollectionChannel) {
    return `${this.base}/refs/${channel}.json`;
  }

  private releaseKey(channel: CollectionChannel, id: CollectionReleaseId) {
    return `${this.base}/${channel}/${id}.json`;
  }

  private artifactKey(digest: Digest) {
    return `${this.base}/artifacts/sha256/${digest.slice(7)}`;
  }

  async head(channel: CollectionChannel, signal: AbortSignal = AbortSignal.timeout(10_000)): Promise<Head> {
    const stored = await jsonAt(this.store, this.refKey(channel), RECORD_BYTES, signal);
    if (!stored) return null;
    const { value, token } = stored;
    if (
      !objectOf(value) ||
      value.schema !== 'collection-ref/1' ||
      value.site !== this.site ||
      value.channel !== channel ||
      !positive(value.generation) ||
      !isReleaseId(value.release)
    )
      damaged();
    return { value: value as unknown as RefRecord, token };
  }

  private async record(channel: CollectionChannel, id: CollectionReleaseId, signal: AbortSignal) {
    const stored = await jsonAt(this.store, this.releaseKey(channel, id), RECORD_BYTES, signal);
    if (!stored) damaged();
    const { value, bytes } = stored;
    if (
      `clr_${bytesDigest(bytes).slice(7)}` !== id ||
      !objectOf(value) ||
      value.schema !== 'collection-release/1' ||
      value.site !== this.site ||
      value.channel !== channel ||
      !positive(value.generation) ||
      !(value.parent === null || isReleaseId(value.parent)) ||
      (value.generation === 1) !== (value.parent === null) ||
      !objectOf(value.collections) ||
      Object.keys(value.collections).length > 50 ||
      !Object.entries(value.collections).every(
        ([name, collection]) => matches(name, COLLECTION_NAME) && publicCollection(collection),
      )
    )
      damaged();
    return value as unknown as ReleaseRecord;
  }

  async pin(channel: CollectionChannel, requested?: string, signal = AbortSignal.timeout(10_000)) {
    if (requested !== undefined && !isReleaseId(requested))
      throw new CollectionLookupError('invalid', 'Invalid collection release ID.');
    const current = await this.head(channel, signal);
    if (!current) throw new CollectionLookupError('missing', 'No collection release on this channel.');
    let id: CollectionReleaseId | null = current.value.release;
    let generation = current.value.generation;
    for (let i = 0; id !== null && i < MAX_HISTORY; i++) {
      const release = await this.record(channel, id, signal);
      if (release.generation !== generation) damaged();
      if (requested === undefined || requested === id) return { release: id, record: release };
      id = release.parent;
      generation--;
    }
    throw new CollectionLookupError('missing', 'Collection release is not on the readable channel history.');
  }

  async loadArtifact(artifact: Artifact, signal = AbortSignal.timeout(10_000)) {
    const stored = await jsonAt(this.store, this.artifactKey(artifact.digest), artifact.bytes, signal);
    if (!stored || stored.bytes.byteLength !== artifact.bytes || bytesDigest(stored.bytes) !== artifact.digest)
      damaged();
    return stored.value;
  }

  async writeArtifact(value: JsonValue): Promise<Artifact> {
    const bytes = canonicalJsonBytes(value);
    if (bytes.byteLength > COLLECTION_ROWS_BYTES)
      throw new CollectionLookupError('limit', 'Public lookup artifact exceeds the collection byte limit.');
    const digest = bytesDigest(bytes);
    await putImmutable(this.store, this.artifactKey(digest), bytes, JSON_TYPE);
    return { digest, bytes: bytes.byteLength };
  }

  async commit(
    channel: CollectionChannel,
    current: Head,
    collections: ReleasedCollections,
    evidence: Pick<ReleaseRecord, 'reviewed' | 'rollbackTo'> = {},
  ) {
    const generation = (current?.value.generation ?? 0) + 1;
    const record: ReleaseRecord = {
      schema: 'collection-release/1',
      site: this.site,
      channel,
      generation,
      parent: current?.value.release ?? null,
      collections,
      ...evidence,
    };
    const bytes = canonicalJsonBytes(jsonValue(record));
    if (bytes.byteLength > RECORD_BYTES)
      throw new CollectionLookupError('limit', 'Collection release record exceeds its byte limit.');
    const release: CollectionReleaseId = `clr_${bytesDigest(bytes).slice(7)}`;
    await putImmutable(this.store, this.releaseKey(channel, release), bytes, JSON_TYPE);
    const ref: RefRecord = { schema: 'collection-ref/1', site: this.site, channel, generation, release };
    const refBytes = canonicalJsonBytes(jsonValue(ref));
    const key = this.refKey(channel);
    if (current && current.token === null) damaged();
    try {
      if (await this.advance(key, current?.token ?? null, refBytes)) return { release, generation };
    } catch (error) {
      if (!(error instanceof StoreError) || error.kind !== 'ambiguous') throw error;
      if ((await this.head(channel))?.value.release === release) return { release, generation };
      throw error;
    }
    if ((await this.head(channel))?.value.release === release) return { release, generation };
    throw new CollectionLookupError('conflict', 'The collection channel changed while preparing the release.');
  }

  private async advance(key: string, token: StoreToken | null, bytes: Uint8Array): Promise<boolean> {
    return token === null
      ? (await this.store.putCreateOnly(key, bytes, JSON_TYPE)).status === 'created'
      : (await this.store.putIfMatch(key, bytes, token, JSON_TYPE)).status === 'ok';
  }
}

export function releaseStorage(store: Store, site: string) {
  return new ReleaseStorage(store, site);
}
