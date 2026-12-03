// Content-source plugin API v1.
//
// What a plugin package imports (`foliwake/plugin-api`): declarations only, plus PLUGIN_API_VERSION (types are erased,
// a plugin never depends on engine internals). Every returned value is checked again by src/sources/validate.ts.
import type { RepositoryAccess, RepositoryRequest } from './plugin-repository.js';
import type { ReadPageSite } from './plugin-read-site.js';
import type { ItemCache } from './plugin-item-cache.js';
import type { SourceDiagnostic } from './plugin-diagnostics.js';
import type { ItemReading } from './plugin-view.js';
import type { ObjectSchema } from './plugin-schema.js';
import type { FetchInit } from './plugin-fetch.js';

export type { RepositoryAccess, RepositoryAuthorization, RepositoryEntry, RepositoryFailure, RepositoryPin, RepositoryRequest } from './plugin-repository.js';
export type { CachedItem, ItemCache } from './plugin-item-cache.js';
export type { SourceBlock, SourceBlockField } from './plugin-blocks.js';
export type { ReadPageSite } from './plugin-read-site.js';
export type { PathClaimant } from './plugin-path-claimant.js';
export type { SourceDiagnostic, SourceErrorCode } from './plugin-diagnostics.js';
export type {
  ItemReading,
  ItemResult,
  ItemStat,
  MediaSize,
  OpenMediaRequest,
  ReadItemRequest,
  StatItemRequest,
} from './plugin-view.js';
export type { FetchInit } from './plugin-fetch.js';
export type { ArraySchema, BooleanSchema, IntegerSchema, ObjectSchema, Schema, StringSchema } from './plugin-schema.js';

export const PLUGIN_API_VERSION = 1;

/**
 * The engine's default wait (ms) when a throttling response, or a
 * `reportRateLimit` call, gives no waiting time. The engine uses exactly
 * this value (single source of truth).
 */
export const DEFAULT_RATE_LIMIT_BACKOFF_MS = 60_000;

/**
 * The largest `retryAfterMs` `reportRateLimit` accepts (9,999,999,999 s —
 * the longest Retry-After delta the engine treats as well-formed). Larger or
 * non-finite values are refused with a TypeError; valid values are never
 * shortened.
 */
export const MAX_REPORTED_RETRY_AFTER_MS = 9_999_999_999 * 1000;

// ---------------------------------------------------------------- descriptor

export interface PluginDescriptor {
  /** `^[a-z][a-z0-9-]{1,39}$` */
  id: string;
  displayName: string;
  /** Filled by the registry from package.json for packages. */
  packageVersion: string;
  apiVersion: 1;
  /** Changes when normalized output changes. */
  normalizationVersion: string;
  configSchema: ObjectSchema;
  credentialSchema: CredentialField[];
  capabilities: {
    readMode: 'immutable-revision' | 'observed-current';
    media: boolean;
    originKinds: Array<'file' | 'element'>;
    /** Documents keep their source-relative paths (Markdown sources). */
    preservesLayout: boolean;
    /** Optional 1–8 (default 1): readPage/readMedia operations of one scan the engine may run at once (contract §6). */ concurrentReads?: number;
    /** Optional: the authoring dialects the plugin's Markdown can carry (`blocks-v3`: `---` slides and `:::` blocks). */ dialects?: string[];
    /** Optional: beginScan({ kind: 'items' }) can list the named items without listing the whole source (ScanHandle.listed). */ scopedListing?: boolean;
  };
  help: { summary: string; links: Array<{ label: string; url: string }>; supported: string[]; unsupported: string[] };
}

export interface CredentialField {
  name: string;
  label: string;
  required: boolean;
  description: string;
}

// ---------------------------------------------------------------- plugin and session

export interface SourcePlugin {
  descriptor: PluginDescriptor;
  /** Pure: no I/O, no secrets in output. `settings` already passed the engine's schema check. */
  validateConfig(settings: Readonly<Record<string, unknown>>): ConfigValidation;
  /** No network activity; returns a per-source session. */
  create(settings: Readonly<Record<string, unknown>>, ctx: SessionContext): Promise<SourceSession>;
}

export type ConfigValidation = { ok: true } | { ok: false; diagnostics: FieldDiagnostic[] };

export interface FieldDiagnostic {
  field: string;
  code: string;
  message: string;
}

export interface SessionContext {
  sourceId: string;
  /** Only the credential names this source declares, resolved; never the whole environment. */
  credentials: Readonly<Record<string, string>>;
  logger: RedactingLogger;
  /**
   * Registers a secret obtained at run time (an access token, a signed
   * assertion) with the engine's redaction BEFORE it is used. Session scope
   * (this sync job or connection check); never persisted or shared. At most
   * 64 distinct values per session; registering a known value again is free;
   * values shorter than 8 characters are refused (TypeError); a 65th distinct
   * value throws a RangeError. Exception texts never contain the value.
   * Absent on engines without support: a plugin that needs runtime secrets
   * then fails with SOURCE_UNSUPPORTED before it obtains or uses one.
   */
  registerSecret?: (value: string) => void;
  // No subprocess (Git) transport: `requestEgress` / `op.egress` were removed; a plugin needing them fails (SOURCE_UNSUPPORTED, §4.1).
  /**
   * DRAFT (Git acquisition, not final yet). Declares, during create() only,
   * the Git repository this session reads through the engine's acquisition
   * (no subprocess, no plugin network access). The engine checks and copies
   * the request; mutating the passed object afterwards has no effect. The
   * engine then provides `op.repository` in every operation of the session.
   * Throws an Error with `code`: SOURCE_CONFIG_INVALID for an invalid request
   * or a second, different request (an identical repeat is ignored);
   * SOURCE_UNSUPPORTED for a call after create() returned or an unsupported
   * host/provider. Absent on engines without acquisition: a Git plugin then
   * fails every operation with SOURCE_UNSUPPORTED and never connects itself.
   */
  requestRepository?: (request: RepositoryRequest) => void;
  /**
   * The engine-owned acquisition cache of this source (a narrow capability: no other state, no
   * R2): verified upstream bytes kept in the site's state directory across syncs. `version` names
   * the plugin's validation rules (`^[a-z0-9][a-z0-9.-]{0,63}$`, else a TypeError). The engine
   * scopes the cache to the site, this source, the plugin's package and normalization versions,
   * the source settings, the access principal of the credentials and `version`: a change of any
   * of them starts empty (the old entries are removed). Absent for a connection check and on
   * engines without the capability: the plugin then downloads as before.
   */
  openItemCache?: (version: string) => ItemCache;
}

/**
 * The optional `readItem` and `openMedia` (plugin-view.ts) let an author view one document without a scan;
 * the optional `statItem` tells whether it changed since the last sync.
 */
export interface SourceSession extends ItemReading {
  checkConnection(op: OperationContext): Promise<ConnectionResult>;
  beginScan(scope: ScanScope, op: OperationContext): Promise<ScanHandle>;
  listItems(scanId: string, cursor: string | null, op: OperationContext): Promise<ItemBatch>;
  readPage(request: ReadPageRequest, op: OperationContext): Promise<PageResult>;
  readMedia(request: ReadMediaRequest, op: OperationContext): Promise<MediaResult>;
  /** Idempotent. */
  close(): Promise<void>;
}

export interface OperationContext {
  signal: AbortSignal;
  /** Epoch ms. */
  deadline: number;
  limits: {
    maxItems: number;
    maxPageBytes: number;
    maxMediaBytes: number;
    maxRequests: number;
    /** Informational: the job's download budget (op.fetch response bodies), set by the operator. */
    maxDownloadBytes?: number;
    /** Informational: the job's disk budget for scanDir + scratchDir, set by the operator. */
    maxDiskBytes?: number;
  };
  /** Private, empty, removed after the operation. */
  scratchDir: string;
  /**
   * The same private directory for every operation of one session (from
   * beginScan to the last readMedia, or one connection check); removed by
   * the engine after the session, also after cancellation, and swept after a
   * crash. Do not create other temporary directories.
   */
  scanDir?: string;
  /**
   * Approved HTTP: http(s) to public addresses only (or hosts the operator
   * allowlists), the resolved address pinned for the connection, at most 5
   * redirects to the same host without a downgrade to http (none with
   * `redirect: 'manual'`: the 3xx is returned), no redirects at
   * all for a request carrying credentials (an Authorization header or a
   * credential value), bounded request and response bodies, bounded retries
   * of GET/HEAD, the operation's deadline and cancellation. Request bodies,
   * tokens and headers are never logged. POST exists to obtain tokens, not
   * to modify source documents. Response bytes count against the job's
   * download budget (a behaviour change; exceeding it stops the job with
   * SOURCE_LIMIT_EXCEEDED). Errors name scheme and host only.
   */
  fetch: (url: string, init?: FetchInit) => Promise<Response>;
  /**
   * Reports provider-specific throttling the engine cannot see in headers
   * (e.g. a 403 whose JSON reason says a quota is exceeded) for ONE real
   * request: a `response` returned by `op.fetch` in this session (a TypeError
   * for any other response). The engine blocks that response's host family
   * for `retryAfterMs` (null: DEFAULT_RATE_LIMIT_BACKOFF_MS; at least 1 s; at
   * most MAX_REPORTED_RETRY_AFTER_MS, else a TypeError; a Retry-After the
   * response carried is never shortened):
   * - `scope: 'account'` (default): for the request's account principal only;
   * - `scope: 'host'`: for EVERY account on that host family. This is a
   *   conservative approximation, not an exact provider quota (e.g. not a
   *   Google Cloud project): it also blocks other projects and accounts that
   *   use the same family. A report can only add or lengthen blocks, never
   *   shorten or remove one.
   * Returns `{ retryAfterMs }`: the effective remaining wait for this
   * response's family and principal after merging, counting every applicable
   * block (account and host-wide, also longer ones other sources or
   * processes recorded). Every later `op.fetch` to that family by an affected
   * account — from any source and job sharing the ledger — throws an Error
   * with `code: 'SOURCE_RATE_LIMITED'` and `retryAfterMs` until the block
   * ends. Not every 403 is throttling: report only what the provider
   * documents as such. Absent on engines without the shared ledger.
   */
  reportRateLimit?: (response: Response, report?: RateLimitReport) => RateLimitReportResult;
  /**
   * DRAFT. Present when the session requested a repository during
   * create(): a new frozen object per operation, bound to this operation's
   * signal, deadline and budgets, sharing the session's pin.
   */
  repository?: RepositoryAccess;
  logger: RedactingLogger;
}

/** Options of OperationContext.reportRateLimit. */
export interface RateLimitReport {
  /** The provider's waiting time (ms); null/absent: DEFAULT_RATE_LIMIT_BACKOFF_MS. */
  retryAfterMs?: number | null;
  /** 'account' (default): the request's account only; 'host': every account on the host family (a conservative approximation). */
  scope?: 'account' | 'host';
}

/** What OperationContext.reportRateLimit returns. */
export interface RateLimitReportResult {
  /** The effective remaining wait (ms) for the response's family and account after merging all applicable blocks. */
  readonly retryAfterMs: number;
}

export interface RedactingLogger {
  info(message: string): void;
  warn(message: string): void;
}

// ---------------------------------------------------------------- scan and items

export type ScanScope = { kind: 'all' } | { kind: 'items'; nativeIds: string[] };

export interface ScanHandle {
  scanId: string;
  consistency: 'immutable-revision' | 'observed-current';
  /**
   * immutable-revision: the pinned revision (required); every page and
   * media revision of this scan is this value or null.
   */
  revision: string | null;
  /**
   * Stable identity of the connected upstream, without secrets: e.g. the
   * repository and chosen subfolder, or a Drive folder ID. A branch or commit
   * is a revision, not a binding. null: the plugin has none (a local folder).
   * The engine persists the first accepted binding; a different one blocks
   * sync and page-ID reuse.
   */
  binding: string | null;
  /**
   * Optional (`capabilities.scopedListing`): 'scope' when an items scope was listed ALONE, without the
   * rest of the source; the engine then keeps every other item as its base has it, unlisted and not
   * verified. Absent: the listing is complete (a plugin may list everything for an items scope).
   */
  listed?: 'scope';
}

export interface ItemDescriptor {
  nativeId: string;
  revision: string | null;
  title?: string;
  /**
   * Optional: the item's document path (source-relative posix), when the plugin knows it at discovery; the
   * ready page's `document` must then be exactly this path. With it, the engine applies the source's path
   * mappings before reading (an ignored file is never read) and names a namespaced page ID after the page
   * path (contract §5, "Page identity without `id`"). Absent: decided after the read, as before.
   */
  path?: string;
  /** Optional content fingerprint of every upstream input of the item (contract §6 "Incremental sync"): equal value, same page and media. */ fingerprint?: string | null;
  /**
   * Optional, display only (pending edits, `foliwake source pending`, and diagnostics that name several
   * items for one page path): when the item was last changed upstream (ISO 8601, as the provider reports
   * it). Never stored, never compared: the engine decides by fingerprint and revision.
   */
  modifiedAt?: string | null;
  /**
   * Optional, display only: who changed the item last, as the provider names them. The display name
   * only (never an e-mail address or a photo); untrusted text, cut to 80 characters. Never stored in
   * a snapshot, the state database, traces or logs.
   */
  modifiedBy?: { name: string } | null;
}

export interface ItemBatch {
  items: ItemDescriptor[];
  next: string | null;
  complete: boolean;
}

export interface ReadPageRequest extends ReadPageSite {
  scanId: string;
  nativeId: string;
  /** Engine-assigned. */
  pageId: string;
  /** The revision the item was listed with (null: none). */
  expectedRevision: string | null;
}

export type PageResult =
  | {
      kind: 'ready';
      nativeId: string;
      pageId: string;
      /** null = the provider has no revision for it. */
      revision: string | null;
      normalizationVersion: string;
      fetchedAt: string;
      /** Source-relative posix path chosen by the plugin, e.g. "help/intro.md". */
      document: string;
      /** Foliwake Markdown; front-matter `id` === pageId. */
      markdown: Uint8Array;
      locations: LocationMap;
      media: MediaReference[];
      /** Warnings only; an error is a `kind: 'error'` result. */
      diagnostics: SourceDiagnostic[];
      /**
       * Optional: facts about the upstream values this page was generated
       * from, as the plugin read them (e.g. hashes of raw field values). The
       * engine stores them with the snapshot item, unread, so an integration
       * can bind an external freshness proof to what the sync actually
       * consumed. Not part of the page input digest (it is part of the
       * snapshot identity). At most 32 keys (`[a-z][a-z0-9_]*`, ≤ 64 chars);
       * values are strings (≤ 8192 chars, no control characters) or null. Never
       * a secret.
       */
      observed?: ObservedValues;
    }
  | { kind: 'missing'; nativeId: string; diagnostic: SourceDiagnostic }
  | { kind: 'error'; nativeId: string; diagnostic: SourceDiagnostic; retryable: boolean; retryAfterMs: number | null };

/** See PageResult `observed`. */
export type ObservedValues = Record<string, string | null>;

/**
 * Where the lines of the generated Markdown document come from. Lines are
 * 1-based and count every line of the document, front matter included;
 * ranges are inclusive. `identity`: line L, column C of the document is line
 * L, column C of `file` (Markdown sources). `ranges`: a diagnostic on line L
 * gets the origin of the first range with fromLine <= L <= toLine (a file
 * origin is shifted by L - fromLine and keeps the column; an element origin
 * is used as is); a line no range covers gets no origin.
 */
export type LocationMap =
  | { kind: 'identity'; file: string }
  | { kind: 'ranges'; ranges: Array<{ fromLine: number; toLine: number; origin: Origin }> };

export type Origin =
  | { kind: 'file'; file: string; line: number; column: number }
  | { kind: 'element'; document: string; tab: string | null; element: string; field: string | null };

/** `name`: document-relative path as written in the Markdown. */
export interface MediaReference {
  name: string;
  handle: string;
  origin: Origin | null;
  /** Optional content fingerprint of the bytes readMedia returns for this reference (contract §6): equal value, equal bytes. */ fingerprint?: string | null;
}

export interface ReadMediaRequest {
  scanId: string;
  nativeId: string;
  handle: string;
}

export type MediaResult =
  | { kind: 'ready'; bytes: Uint8Array; mediaType: string; revision: string | null }
  | { kind: 'error'; diagnostic: SourceDiagnostic; retryable: boolean; retryAfterMs: number | null };

export interface ConnectionResult {
  ok: boolean;
  target: string;
  revision: string | null;
  /** As ScanHandle.binding; a check never changes the accepted binding. */
  binding: string | null;
  diagnostics: SourceDiagnostic[];
}
