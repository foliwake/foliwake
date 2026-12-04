// Record shapes, IDs and storage keys (contract §3, §5).
import { randomBytes } from 'node:crypto';

import { type Digest, canonicalBytes, digestRecord, hexOf } from '../canonical.js';
import { count } from '../instrumentation.js';
import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';

// ---------------------------------------------------------------- IDs
// Serialized strings are unchanged; the prefixes keep the kinds apart at
// compile time (a content release ID cannot be passed as a code release ID).

/** `cr_<64 hex>`: digest of the canonical content release record. */
export type ContentReleaseId = `cr_${string}`;
/** `cd_<64 hex>` (branch selections also accept 32–64 hex): digest of the canonical code release record. */
export type CodeReleaseId = `cd_${string}`;
/** `sr_<32 hex>`: opaque, generated once per prepared site release. */
export type SiteReleaseId = `sr_${string}`;
/** `op_<32 hex>`: opaque, generated once per operation (publisher and branch manager). */
export type OperationId = `op_${string}`;

export type Channel = 'live' | 'preview';
export type KeyPrefix = '' | 'preview/';

// ---------------------------------------------------------------- records

/**
 * Page metadata of a content entry; `lang` only when the page declares one. `blocks` only on pages that use site
 * blocks: the signature of each site block definition the page was compiled with. `template` only on pages that
 * name one. `compiled_with` on both kinds: the code release the page was compiled against. `authoring`: the
 * effective dialect, null for none, on every entry. `image_cdn` only on an entry whose images a CDN resizes (site
 * setting `media.resize: "cdn"`): the CDN origin its srcset URLs use (@foliwake/release-formats/media-urls); other
 * entries keep their digests.
 */
export interface ContentEntryMetadata {
  /** Preview only: soft-check problem codes (BLOCKS_*) of a block shown as a problem box; a release refuses such an entry. */
  problems?: string[];
  title: string | null;
  description: string | null;
  components: string[];
  lang?: string;
  template?: string;
  blocks?: Record<string, string>;
  /**
   * Only on pages with inline references (content-components.md §3.7): the signature of each
   * reference table used, by kind.
   */
  references?: Record<string, string>;
  compiled_with?: string;
  authoring?: string | null;
  image_cdn?: string;
  /**
   * Page fields: the open front matter keys of the page (content-components.md §2.2), each a text or a
   * list of texts. Only on an entry of a page that has some, so other entries keep their digests.
   */
  fields?: Record<string, string | string[]>;
  /** The URL of the page image (front matter `image`, its largest variant); only on a page that names one. */
  image?: string;
}

/** One page of a content release (contract §3.1). */
export interface ContentEntry {
  page_id: string;
  body: Digest;
  metadata: ContentEntryMetadata;
  media: string[];
  source_digest: Digest;
  /**
   * Preview only (preview Markdown URLs): digest of the exact pinned Markdown
   * bytes this entry was rendered from, stored at `preview/markdown/sha256/<hex>`
   * (markdownKey). Absent on live entries, on entries written before this field
   * existed and when the source exceeded MARKDOWN_MAX_BYTES. Not covered by
   * entryDigest: it is derived from the source, never a rendering difference.
   */
  markdown?: Digest;
}

/** content-releases/<cr>.json (contract §3.1). Keys of `entries` are URL paths. */
export interface ContentReleaseRecord {
  schema: 'content-release/1';
  html_contract: number;
  entries: Record<string, ContentEntry>;
}

/** code-releases/<cd>.json (contract §3.2). */
export interface CodeReleaseRecord {
  schema: 'code-release/1';
  html_contract: number;
  shell: string;
  component_assets: string;
  files: Record<string, Digest>;
}

/** The verified repository binding of a pinned revision. */
export interface SourceRepository {
  mode: 'remote' | 'local';
  identity: string;
}

/** Operation kinds recorded on site releases (`preview` for the preview channel). */
export type SiteReleaseOperationKind = 'content_publish' | 'unpublish' | 'code_release' | 'rollback_full' | 'rollback_code' | 'preview' | 'site_migration';

/**
 * One query index of a site release (docs/contracts/releases-delivery.md): the
 * digest of the immutable object `<prefix>indexes/sha256/<hex>`, its row count
 * and its columns (`path` first, then the declared properties).
 */
export interface IndexManifestEntry {
  digest: Digest;
  rows: number;
  columns: string[];
}

/**
 * The sitemap of a site release (query-index.md §3): the digest of the
 * immutable object `<prefix>sitemaps/sha256/<hex>`, the canonical origin its
 * URLs were built with (pinned at preparation), the number of URLs, and the path it is served at when
 * query.yaml names one other than `/sitemap.xml` (absent: `/sitemap.xml`).
 */
export interface SitemapManifestEntry {
  digest: Digest;
  origin: string;
  urls: number;
  target?: string;
}

/** site-releases/<sr>.json and preview/site-releases/<sr>.json (contract §3.3). Optional fields are absent, not null. */
export interface SiteReleaseRecord {
  schema: 'site-release/1';
  site: string;
  content_release: ContentReleaseId;
  code_release: CodeReleaseId;
  html_contract: number;
  parent: SiteReleaseId | null;
  operation: { id: OperationId; kind: SiteReleaseOperationKind; pages: string[] };
  /** init, promotion, code rollback: `git:<sha>`. */
  source_revision?: string;
  source_repository?: SourceRepository;
  /** rollback_full / rollback_code: the site release rolled back to. */
  rollback_to?: string;
  /** preview: the live site release the preview started from. */
  live_site_release?: SiteReleaseId;
  /**
   * preview (preview-preserve): `selected` — an explicit-page update that
   * replaced only `operation.pages`; absent — a full preview (live entries plus
   * every prepared page) or a release written before this field existed.
   * `migration` — every page built against this release's code, which is not live yet
   * (`migration prepare`); it goes live only as this whole pair (`migration commit`).
   */
  preview_update?: 'selected' | 'migration';
  /** preview `selected`: the preview site release whose other entries it kept (absent: there was no preview). */
  retained_from?: SiteReleaseId;
  /**
   * preview: the code release named by `preview --code`, when it is not `code_release`. The release
   * was prepared to be seen on that code, so `publish --expect` refuses it. Absent: no such code was
   * named, or the release predates this field; it is then the pair the plain preview host shows.
   */
  prepared_for_code?: CodeReleaseId;
  /**
   * promotion / code rollback: the highest deployment ordering sequence any
   * code promotion of this site carried so far (carried forward by every
   * later code release; content releases omit it). A promotion with a lower
   * sequence is superseded (src/publish/index.ts codeSequenceMark).
   */
  code_sequence?: number;
  /**
   * Query indexes by target path (query-index.md §2), built with the release
   * (a full rollback copies them). Absent: the code release has no query.yaml,
   * or the release predates query indexes; its index routes answer 404.
   */
  indexes?: Record<string, IndexManifestEntry>;
  /** The sitemap (query-index.md §3); absent: none was built (no sitemap configured, no origin, or an older release). */
  sitemap?: SitemapManifestEntry;
  created_at: string;
}

/** refs/live.json and refs/preview.json (contract §3.4). */
export interface SiteRefRecord {
  schema: 'site-ref/1';
  site: string;
  channel: Channel;
  generation: number;
  site_release: SiteReleaseId;
  operation: OperationId;
  committed_at: string;
  /** The operation that rewrote this ref to stop its own timed-out CAS from landing (contract §6.6). Nothing else changes. */
  fenced_by?: OperationId;
}

/** code-provenance/<cd>/<sha>.json (`source_repository` is optional). */
export interface CodeProvenanceRecord {
  schema: 'code-provenance/1';
  code_release: CodeReleaseId;
  source_revision: string;
  source_repository?: SourceRepository;
}

// ---------------------------------------------------------------- keys and constants

export const HTML_CONTRACT = 2;
export const LIVE_KEY = 'refs/live.json';
export const PREVIEW_KEY = 'refs/preview.json';
// Preview channel (releases contract §3.4): bodies,
// media and records live under this prefix; code releases stay shared.
export const PREVIEW_PREFIX = 'preview/';
export const refKey = (channel: Channel | null): string => (channel === 'preview' ? PREVIEW_KEY : LIVE_KEY);
export const channelPrefix = (channel: Channel | null): KeyPrefix => (channel === 'preview' ? PREVIEW_PREFIX : '');
export const JSON_TYPE = 'application/json';
export const HTML_TYPE = 'text/html; charset=utf-8';

export const blobKey = (digest: Digest): string => `blobs/sha256/${hexOf(digest)}`;
// Preview Markdown URLs: the pinned Markdown of a preview entry. Own namespace (never
// `blobs/`), only ever written with the preview prefix; no origin route maps to it.
export const MARKDOWN_TYPE = 'text/markdown; charset=utf-8';
export const MARKDOWN_MAX_BYTES = 2 * 1024 * 1024;
export const MARKDOWN_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
export const markdownKey = (digest: Digest, prefix: KeyPrefix = PREVIEW_PREFIX): string => `${prefix}markdown/sha256/${hexOf(digest)}`;
/** A live entry: the same entry without the preview-only `markdown` field. */
export function withoutMarkdown(entry: ContentEntry): ContentEntry {
  if (!Object.hasOwn(entry, 'markdown')) return entry;
  const { markdown: _markdown, ...rest } = entry;
  return rest;
}
export const contentReleaseKey = (id: ContentReleaseId, prefix: KeyPrefix = ''): string => `${prefix}content-releases/${id}.json`;
export const codeReleaseKey = (id: CodeReleaseId): string => `code-releases/${id}.json`;
export const siteReleaseKey = (id: SiteReleaseId, prefix: KeyPrefix = ''): string => `${prefix}site-releases/${id}.json`;
export const codeFileKey = (cdId: CodeReleaseId, file: string): string => `code/${cdId}/${file}`;
// Immutable provenance record, one per (code release, pinned commit).
export const codeProvenanceKey = (cdId: CodeReleaseId, sha: string): string => `code-provenance/${cdId}/${sha}.json`;
// `source_repository` ({ mode: 'remote' | 'local', identity }) is an
// optional field; records written without it stay valid.
export function codeProvenanceRecord(cdId: CodeReleaseId, sourceRevision: string, sourceRepository: SourceRepository | null = null): CodeProvenanceRecord {
  const record: CodeProvenanceRecord = { schema: 'code-provenance/1', code_release: cdId, source_revision: sourceRevision };
  if (sourceRepository) record.source_repository = sourceRepository;
  return record;
}

/** A verified repository binding ({mode, identity}) or null when malformed. */
export function normalizeSourceRepository(value: unknown): SourceRepository | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || !('mode' in value) || (value.mode !== 'remote' && value.mode !== 'local') || !('identity' in value) || typeof value.identity !== 'string' || value.identity === '') return undefined;
  return { mode: value.mode, identity: value.identity };
}

export const newOperationId = (): OperationId => `op_${randomBytes(16).toString('hex')}`;
export const newSiteReleaseId = (): SiteReleaseId => `sr_${randomBytes(16).toString('hex')}`;

export function contentReleaseId(record: ContentReleaseRecord): ContentReleaseId {
  return `cr_${hexOf(digestRecord(record))}`;
}

/** ID of a code release record (also of an unverified one read back from the store). */
export function codeReleaseId(record: unknown): CodeReleaseId {
  return `cd_${hexOf(digestRecord(record))}`;
}

/** The parts of an entry its digest covers. */
export type EntryDigestInput = Pick<ContentEntry, 'page_id' | 'body' | 'metadata' | 'media'>;

/** Entry digest: canonical {page_id, body, metadata, media, html_contract} (contract §5). */
export function entryDigest(entry: EntryDigestInput, htmlContract: number): Digest {
  return digestRecord({
    page_id: entry.page_id,
    body: entry.body,
    metadata: entry.metadata,
    media: entry.media,
    html_contract: htmlContract,
  });
}

export function contentReleaseRecord(entries: Record<string, ContentEntry>, htmlContract: number): ContentReleaseRecord {
  const sorted: Record<string, ContentEntry> = {};
  for (const key of Object.keys(entries).sort()) sorted[key] = entries[key];
  return { schema: 'content-release/1', html_contract: htmlContract, entries: sorted };
}

/** One stored object a content entry references, with the SHA-256 its bytes must have (null: the key carries no content address). */
export interface EntryObject {
  key: string;
  digest: Digest | null;
}

/**
 * Every stored object a content entry references — the ONE list the publisher's
 * live→preview copy, kept-entry verification and uploads iterate (preview-preserve):
 * its body blob (`<prefix>blobs/sha256/<hex>`, prefix of the channel the entry belongs
 * to), its media keys as listed (already in channel form) and, when set, its
 * preview Markdown (`<prefix>markdown/sha256/<hex>`; only preview entries carry it).
 */
export function entryObjectKeys(entry: Pick<ContentEntry, 'body' | 'media' | 'markdown'>, prefix: KeyPrefix): EntryObject[] {
  const objects: EntryObject[] = [{ key: `${prefix}${blobKey(entry.body)}`, digest: entry.body }];
  for (const key of entry.media) {
    const hex = /(?:^|\/)media\/([0-9a-f]{64})\.[a-z0-9]+$/.exec(key)?.[1];
    objects.push({ key, digest: hex ? `sha256:${hex}` : null });
  }
  if (entry.markdown !== undefined) objects.push({ key: markdownKey(entry.markdown, prefix), digest: entry.markdown });
  return objects;
}

/** {path, entry} of the entry for page_id, or null. */
export function findEntry(contentRelease: Pick<ContentReleaseRecord, 'entries'>, pageId: string): { path: string; entry: ContentEntry } | null {
  for (const [entryPath, entry] of Object.entries(contentRelease.entries)) {
    if (entry.page_id === pageId) return { path: entryPath, entry };
  }
  return null;
}

/** Live entry digest for page_id, or "absent". */
export function liveEntryDigest(contentRelease: ContentReleaseRecord, pageId: string): Digest | 'absent' {
  const found = findEntry(contentRelease, pageId);
  return found ? entryDigest(found.entry, contentRelease.html_contract) : 'absent';
}

export function liveRefRecord({
  site,
  channel = 'live',
  generation,
  siteRelease,
  operation,
  committedAt,
}: {
  site: string;
  channel?: Channel;
  generation: number;
  siteRelease: SiteReleaseId;
  operation: OperationId;
  committedAt: string;
}): SiteRefRecord {
  return {
    schema: 'site-ref/1',
    site,
    channel,
    generation,
    site_release: siteRelease,
    operation,
    committed_at: committedAt,
  };
}

export { canonicalBytes };

// ---------------------------------------------------------------- reading store JSON

/**
 * `value[key]` with JavaScript property-access semantics for parsed JSON:
 * TypeError for null/undefined (as `value.key` throws), undefined for other
 * primitives.
 */
export function propertyOf(value: unknown, key: string): unknown {
  if (value === null || value === undefined) throw new TypeError(`Cannot read properties of ${value} (reading '${key}')`);
  if (typeof value !== 'object') return undefined;
  return (value as Record<string, unknown>)[key]; // an object (checked above): plain property read
}

/** `value?.[key]` for parsed JSON. */
export function optionalPropertyOf(value: unknown, key: string): unknown {
  return value === null || value === undefined ? undefined : propertyOf(value, key);
}

/**
 * Release records and refs this engine reads back from the store. They are
 * written create-only by a publisher (content and code records are
 * content-addressed; site releases are reached only through committed refs
 * and parents), and the engine has always trusted their shape instead of
 * re-validating every read. That trust is kept, and this is the one place it
 * is asserted: callers pass the parsed JSON and name the record kind.
 * (Code releases being promoted are verified field by field in code.ts.)
 */
export interface TrustedRecords {
  'site-ref': SiteRefRecord;
  'site-release': SiteReleaseRecord;
  'content-release': ContentReleaseRecord;
  'code-release': CodeReleaseRecord;
}

export function trustRecord<K extends keyof TrustedRecords>(_kind: K, value: unknown): TrustedRecords[K] {
  return value as TrustedRecords[K]; // trusted store record of kind K (see TrustedRecords)
}

/** Reads an immutable record; the parsed JSON is `unknown` until a caller narrows or trusts it. */
export type RecordReader = (key: string) => Promise<unknown>;

/**
 * Immutable-record reader with an in-memory cache by key (records never change).
 * Missing records are not cached. With `shared` (one operation's records,
 * createOperationRecords()), exact bytes another reader of the SAME operation
 * already read are parsed instead of read again, and bytes read here are
 * offered to it.
 */
export function createRecordReader(store: Pick<Store, 'get'>, shared: OperationRecords | null = null): RecordReader {
  const cache = new Map<string, unknown>();
  return async function readRecord(key: string): Promise<unknown> {
    if (cache.has(key)) return cache.get(key);
    const known = shared?.get(key);
    if (known) {
      count('records.shared');
      const value: unknown = JSON.parse(known.toString('utf8'));
      cache.set(key, value);
      return value;
    }
    const result = await store.get(key);
    if (result.status !== 'ok') throw new StoreError('integrity', `Record ${key} is missing from the store`);
    const value: unknown = JSON.parse(result.body.toString('utf8'));
    cache.set(key, value);
    shared?.offer(key, result.body);
    return value;
  };
}

// ---------------------------------------------------------------- one operation's immutable records (W2)

/** Immutable release records (never refs, transition markers or provenance). */
const SHAREABLE = /^(?:preview\/)?(site-releases|content-releases|code-releases)\/([A-Za-z0-9_]+)\.json$/;

/**
 * The exact bytes of immutable release records one operation has read, shared
 * by its readers (source opening's store read, the publisher). Scope: one
 * operation; create it per operation and drop it afterwards — it is never a
 * cross-operation or persistent "verified" ledger. Accepted only for record
 * keys (refs and markers are mutable and always read fresh), only as
 * well-formed JSON, and a content release only when its bytes hash to its
 * content-addressed name; anything else is refused and its reader reads the
 * store as before. Missing records are never remembered. Bounded.
 */
export interface OperationRecords {
  get(key: string): Buffer | undefined;
  offer(key: string, bytes: Buffer): void;
  readonly size: number;
}

export function createOperationRecords({ maxEntries = 256 }: { maxEntries?: number } = {}): OperationRecords {
  const bytesByKey = new Map<string, Buffer>();
  return {
    get: (key) => bytesByKey.get(key),
    offer(key, bytes) {
      if (bytesByKey.has(key) || bytesByKey.size >= maxEntries) return;
      const match = SHAREABLE.exec(key);
      if (!match) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(bytes.toString('utf8'));
      } catch {
        return;
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      if (match[1] === 'content-releases' && contentReleaseId(trustRecord('content-release', parsed)) !== match[2]) return;
      if (match[1] === 'code-releases' && codeReleaseId(trustRecord('code-release', parsed)) !== match[2]) return;
      bytesByKey.set(key, Buffer.from(bytes)); // a private copy: later changes to the caller's buffer cannot reach it
    },
    get size() {
      return bytesByKey.size;
    },
  };
}
