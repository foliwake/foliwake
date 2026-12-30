// Administration of one site's own bucket, on local disk or on an S3-compatible service: list its objects
// by key, read one, check one, delete some, count them, and (local disk) the free space. The store port
// (./types.ts) only reads and writes, on purpose: a delete is never part of publishing. This module is for
// the owner's operations on the site's own bucket (the storage reset, the rollback of a site's creation,
// moving a site's storage); each caller checks first that the bucket is the site's (`site.json`).
//
// Errors name the bucket and the key: callers log them and answer with fixed texts.
import { AwsClient } from 'aws4fetch';

import { fileBucketRoot, isFileEndpoint } from '../sites/storage-config.js';
import { countLocal, deleteLocalObjects, hasLocalObject, listLocalPage, localFreeBytes } from './local-admin.js';
import { openStore } from './open.js';
import { createS3Store, type S3StoreOptions } from './s3.js';

/** One object of a listing. `sha256`: the hash the local store recorded (hex); S3 listings have none. */
export interface BucketObject {
  key: string;
  size: number;
  sha256?: string;
}

export interface StorageCount {
  kind: 'local' | 's3';
  objects: number;
  bytes: number;
  /** The listing stopped at its limit: there are more. */
  truncated: boolean;
}

export interface ListOptions {
  /** Only keys that start with it ('' for all). */
  prefix?: string;
  /** Only keys after this one, in byte order ('' or absent: from the start). */
  after?: string;
  /**
   * For a caller to whom "not listed" must mean "not there" (S3): a missing bucket is an error too, and so is a page
   * that is not a whole list (InvalidListing). A service can answer 200 with less than that.
   */
  strict?: boolean;
}

/** An answer to a listing that does not say what is in the bucket. */
export class InvalidListing extends Error {
  constructor() {
    super('the answer to a listing is not a valid list');
  }
}

export interface BucketAdmin {
  readonly kind: 'local' | 's3';
  /** The objects in key order, a page (at most 1,000) at a time. A missing bucket has no pages. */
  list(options?: ListOptions): AsyncGenerator<BucketObject[]>;
  /** The object's bytes; null when there is no such object or no such bucket. */
  read(key: string): Promise<Buffer | null>;
  /** Whether there is an object at `key` (false in a missing bucket). */
  exists(key: string): Promise<boolean>;
  /** Deletes these objects; a key without an object is no error. */
  remove(keys: readonly string[]): Promise<void>;
  /** The objects under `prefix` and their bytes (S3: stops after MAX_COUNT_PAGES pages, `truncated`). */
  count(prefix?: string): Promise<StorageCount>;
  /** Bytes free on the disk of a local bucket; null on S3. */
  freeBytes(): Promise<number | null>;
}

/** Objects per listing page: what S3 answers at most. */
export const PAGE_SIZE = 1000;
/** Pages a count reads at most (two million objects). */
export const MAX_COUNT_PAGES = 2000;
/** Deletes sent at once to S3. */
const DELETE_CONCURRENCY = 8;

/**
 * The longest a call of `remove` may take on S3: its requests are aborted after it (a request that has not
 * been sent by then is never sent). Whoever stops a deleting process waits at least this long, plus a margin
 * for a request the service took and acts on late, before it trusts that no delete of it lands any more.
 * Tests set it lower.
 */
export const deleteBounds = { timeoutMs: 30_000 };

/** A test seam, never set by the engine: runs for each S3 delete after it is signed, before it is sent. */
export const bucketDeleteTestHooks: { beforeSend?: (key: string) => Promise<void> } = {};

/** The admin of the bucket a site's store configuration names. */
export function bucketAdmin(config: S3StoreOptions): BucketAdmin {
  return isFileEndpoint(config.endpoint) ? localAdmin(config) : s3Admin(config);
}

/** A missing bucket: the local store says `missing_bucket`; S3 answers a read with 404 `NoSuchBucket`. */
function isMissingBucket(error: unknown): boolean {
  const { kind, status } = (error ?? {}) as { kind?: string; status?: number | null };
  return kind === 'missing_bucket' || status === 404;
}

async function readThrough(config: S3StoreOptions, key: string): Promise<Buffer | null> {
  try {
    const got = await openStore(config).get(key);
    return got.status === 'ok' ? got.body : null;
  } catch (error) {
    if (isMissingBucket(error)) return null;
    throw error;
  }
}

// ---------------------------------------------------------------- local disk

function localAdmin(config: S3StoreOptions): BucketAdmin {
  const root = fileBucketRoot(config.endpoint, config.bucket);
  return {
    kind: 'local',
    list: (options = {}) => listLocal(root, options),
    read: (key) => readThrough(config, key),
    exists: async (key) => hasLocalObject(root, key),
    remove: async (keys) => void deleteLocalObjects(root, keys),
    count: async (prefix = '') => ({ kind: 'local', ...countLocal(root, prefix), truncated: false }),
    freeBytes: () => localFreeBytes(root),
  };
}

async function* listLocal(root: string, { prefix = '', after = '' }: ListOptions): AsyncGenerator<BucketObject[]> {
  let cursor = after;
  for (;;) {
    const page = listLocalPage(root, { prefix, after: cursor, limit: PAGE_SIZE });
    if (page.length > 0) yield page;
    if (page.length < PAGE_SIZE) return;
    cursor = page[page.length - 1]?.key ?? cursor;
  }
}

// ---------------------------------------------------------------- S3

/** A signer for the bucket and its base URL (path style: `<endpoint>/<bucket>`). */
export function bucketClient(config: S3StoreOptions): { client: AwsClient; base: string } {
  const { endpoint, bucket, region, accessKeyId, secretAccessKey } = config;
  const client = new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region, retries: 0 });
  return { client, base: `${endpoint.replace(/\/+$/, '')}/${encodeURIComponent(bucket)}` };
}

const objectUrl = (base: string, key: string): string => `${base}/${key.split('/').map(encodeURIComponent).join('/')}`;

function s3Admin(config: S3StoreOptions): BucketAdmin {
  const { client, base } = bucketClient(config);
  const store = createS3Store(config);
  const removeAll = (keys: readonly string[]): Promise<void> => {
    // One deadline for the call, set as it starts: every request of it is aborted at the same moment.
    const deadline = AbortSignal.timeout(deleteBounds.timeoutMs);
    const removeOne = (key: string) => deleteS3Object(client, objectUrl(base, key), key, deadline);
    return inBatches(keys, DELETE_CONCURRENCY, removeOne);
  };
  return {
    kind: 's3',
    list: (options = {}) => listS3(client, base, options),
    read: (key) => readThrough(config, key),
    exists: async (key) => (await store.head(key)).status === 'ok',
    remove: removeAll,
    count: (prefix = '') => countS3(listS3(client, base, { prefix })),
    freeBytes: async () => null,
  };
}

/**
 * Runs `run` on the items, `size` at a time. A failure is answered only once every request of its batch has
 * settled: no request of a call is still in flight when the call has answered.
 */
async function inBatches<T>(items: readonly T[], size: number, run: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += size) {
    const settled = await Promise.allSettled(items.slice(i, i + size).map(run));
    const failed = settled.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
}

async function deleteS3Object(client: AwsClient, url: string, key: string, deadline: AbortSignal): Promise<void> {
  const request = await client.sign(url, { method: 'DELETE' });
  await bucketDeleteTestHooks.beforeSend?.(key);
  const res = await fetch(request, { signal: deadline });
  await res.arrayBuffer();
  if (!res.ok && res.status !== 404) throw new Error(`deleting ${key} failed with ${res.status}`);
}

async function countS3(pages: AsyncGenerator<BucketObject[]>): Promise<StorageCount> {
  const count: StorageCount = { kind: 's3', objects: 0, bytes: 0, truncated: false };
  let read = 0;
  for await (const page of pages) {
    count.objects += page.length;
    count.bytes += page.reduce((sum, item) => sum + item.size, 0);
    read += 1;
    if (read >= MAX_COUNT_PAGES) return { ...count, truncated: true };
  }
  return count;
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
const XML_REFERENCE = /&(?:(lt|gt|quot|apos|amp)|#x([0-9a-f]+)|#(\d+));/gi;

function decodeReference(whole: string, name?: string, hex?: string, decimal?: string): string {
  if (name) return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
  const code = hex ? Number.parseInt(hex, 16) : Number(decimal);
  return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
}

/** XML text to plain text in one pass: named entities and numeric references; decoded text stays as it is. */
export function decodeXmlText(text: string): string {
  return text.replace(XML_REFERENCE, decodeReference);
}

/** Keys in byte order (UTF-8), as S3 and the filesystem store sort them; JS string order is UTF-16. */
export function compareKeys(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

const tagText = (xml: string, tag: string): string | null =>
  new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)?.[1] ?? null;

function parseListPage(xml: string): { items: BucketObject[]; next: string | null } {
  const items = [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map((match) => ({
    key: decodeXmlText(tagText(match[1] ?? '', 'Key') ?? ''),
    size: Number(tagText(match[1] ?? '', 'Size') ?? 0),
  }));
  const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
  const next = truncated ? decodeXmlText(tagText(xml, 'NextContinuationToken') ?? '') : '';
  return { items, next: next || null };
}

const WHOLE_LIST = /<ListBucketResult[\s>][\s\S]*<\/ListBucketResult>\s*$/;
const countOf = (xml: string, tag: string): number => xml.split(tag).length - 1;

/** Throws unless `xml` is a list from its beginning to its end, with a name for each object and the way to go on. */
function assertWholeList(xml: string, { items, next }: ReturnType<typeof parseListPage>): void {
  const isEachRead = ['<Contents>', '</Contents>'].every((tag) => countOf(xml, tag) === items.length);
  const isEachNamed = items.every((item) => item.key !== '');
  const isTold = !/<IsTruncated>\s*true/.test(xml) || next !== null;
  if (WHOLE_LIST.test(xml) && isEachRead && isEachNamed && isTold) return;
  throw new InvalidListing();
}

function listUrl(base: string, prefix: string, after: string, continuation: string | null): string {
  const url = new URL(base);
  url.searchParams.set('list-type', '2');
  if (prefix) url.searchParams.set('prefix', prefix);
  if (continuation) url.searchParams.set('continuation-token', continuation);
  else if (after) url.searchParams.set('start-after', after);
  return url.toString();
}

const isAfter = (key: string, after: string): boolean => after === '' || compareKeys(key, after) > 0;

/** ListObjectsV2 under `prefix`, page by page (a missing bucket: no pages). */
async function* listS3(client: AwsClient, base: string, options: ListOptions): AsyncGenerator<BucketObject[]> {
  const { prefix = '', after = '', strict = false } = options;
  let continuation: string | null = null;
  for (let page = 0; page < 1_000_000; page += 1) {
    const res = await fetch(await client.sign(listUrl(base, prefix, after, continuation), { method: 'GET' }));
    const xml = await res.text();
    if (res.status === 404 && !strict) return;
    if (res.status !== 200) throw new Error(`listing the bucket failed with ${res.status}`);
    const listed = parseListPage(xml);
    if (strict) assertWholeList(xml, listed);
    const { items, next } = listed;
    // Never a key outside the prefix or before the cursor, whatever the service answered.
    const kept = items.filter((item) => item.key !== '' && item.key.startsWith(prefix) && isAfter(item.key, after));
    if (kept.length > 0) yield kept;
    continuation = next;
    if (!continuation) return;
  }
}
