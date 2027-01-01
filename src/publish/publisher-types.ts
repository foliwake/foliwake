// The publisher's public types (Publisher, its options and results) and isSiteReleaseId, moved from
// index.ts, which re-exports them. Requests: publisher-requests.ts.
import type { BindingRoots } from '../bindings/retention.js';
import type { AssetReading } from '../catalog/index.js';
import type { CollectionReading } from '../collections/reading.js';
import type { DatabaseSync } from 'node:sqlite';

import type { Diagnostic } from '../content/diagnostics.js';
import type { KnownFiles } from '../content/known-files.js';
import type { PageMapper } from '../content/page-mapping.js';
import type { DataSettings } from '../files/kinds.js';
import type { FileCeilings } from '../files/size-limits.js';
import type { ImageLoading, ImageResize } from '../media/resize.js';
import type { DeliveryCeiling } from '../sites/delivery-ceiling.js';
import type { Store } from '../store/types.js';
import type { BlockDefinitionWarning } from './code.js';
import type {
  InvalidationRow,
  OperationKind,
  OperationState,
  PublishIntent,
  PublisherDatabase,
  SkippedPage,
  SourceInput,
} from './db.js';
import type { MigrationReview } from './pending-preview.js';
import type { PublishProgress } from './progress-events.js';
import type { PendingForCache, Purger } from './purge-types.js';
import type {
  CodeReleaseId,
  ContentReleaseId,
  OperationId,
  OperationRecords,
  SiteReleaseId,
  SiteReleaseOperationKind,
  SourceRepository,
} from './records.js';
import type {
  CaptureRequest,
  CommitMigrationRequest,
  PagesRequest,
  PrepareMigrationRequest,
  PreviewRequest,
  PromoteRequest,
  RollbackRequest,
} from './publisher-requests.js';
import type { UnpreviewRequest } from './unpreview.js';

const ROLLBACK_ID = /^sr_[0-9a-f]{32}$/;

/** A committed site release ID as rollback accepts it (`sr_<32 hex>`). */
export function isSiteReleaseId(value: unknown): value is SiteReleaseId {
  return typeof value === 'string' && ROLLBACK_ID.test(value);
}

/** What the `afterSnapshot` test hook observes. */
export interface SnapshotObservation {
  rendered: Array<string | null>;
  mediaRead: string[];
}

/**
 * Test hooks; each receives a structured clone. A throw simulates a crash (it propagates, no state is recorded for it).
 */
export interface PublisherHooks {
  afterPrepared?: (intent: PublishIntent) => unknown;
  beforeCas?: (intent: PublishIntent) => unknown;
  afterCas?: (intent: PublishIntent) => unknown;
  afterCodePin?: (intent: PublishIntent) => unknown;
  afterPin?: (intent: PublishIntent) => unknown;
  afterSnapshot?: (observation: SnapshotObservation) => unknown;
}

export type IntentHookName = Exclude<keyof PublisherHooks, 'afterSnapshot'>;

/** The verified repository binding, or a function that verifies it. Validated at run time. */
export type RepositoryOption =
  SourceRepository | null | (() => SourceRepository | null | Promise<SourceRepository | null>);

export interface PublisherOptions {
  store?: Store;
  dbPath?: string;
  /** Absolute site root (the Git work tree code is captured from). */
  cwd?: string;
  /** Absolute content root (default `<cwd>/content`). */
  contentRoot?: string;
  /** Source directories of a combined content root (src/publish/snapshot.ts). */
  sourceRoots?: readonly string[] | null;
  /** F2: a directory on the content root's file system where the pin is built with hard links (an immutable content root: selected snapshots); null: copied into the system temp folder. */
  pinWithLinks?: string | null;
  /** What is known of an immutable content root's files (src/content/known-files.ts); absent: it is listed. */
  known?: KnownFiles | null;
  /** The path mappings of the content root's sources (src/publish/snapshot.ts `mapper`); absent: none. */
  mapper?: PageMapper | null;
  /** The plugins of the site's sources: some cannot have `blocks-v3` as the default dialect. */
  sourcePlugins?: readonly string[];
  site?: string;
  /**
   * Who resizes images and how browsers load them (site setting `media`, src/media/resize.ts); absent: the engine,
   * `lazy`.
   */
  imageResize?: ImageResize;
  imageLoading?: ImageLoading;
  /** The site's data setting (src/sites/file-settings.ts): data files in releases, their size limit; absent: none. */
  data?: DataSettings | null;
  /**
   * How collections are read (site setting `collections`, structured-content.md §5.5): previews then resolve
   * references to entities, from the tables of the snapshots each operation pinned. Absent or null: none.
   */
  collections?: CollectionReading | null;
  redirects?: {
    /** Raw redirect tables are available independently of the collections setting. */
    tables?: CollectionReading;
    /** Prove this channel can serve the private redirect object before making it current. */
    warning?: (channel: 'preview' | 'live') => string | undefined;
    supportsFormat?: (
      channel: 'preview' | 'live',
      explain: (message: string) => void,
      version: number,
    ) => Promise<boolean>;
  };
  /** How the site's media catalog is read (media-catalog.md §7.4); absent or null: pages cannot name its items. */
  assets?: AssetReading | null;
  /**
   * The installation's ceilings of file sizes (its top-level `files`), set only when it names some: a site without
   * `files` still has release entries with data files held to them. Absent: the registry's default ceilings.
   */
  fileCeilings?: FileCeilings;
  /** The largest file that what delivers the site can send (src/sites/delivery-ceiling.ts); absent or null: any. */
  deliveryCeiling?: DeliveryCeiling | null;
  /**
   * Object requests of one upload or check phase in flight at most (1–64); absent: FOLIWAKE_STORE_CONCURRENCY, else 16.
   */
  objectConcurrency?: number;
  /**
   * Read back an existing shared media object instead of trusting it by its size (upload-session.ts head
   * first); absent: FOLIWAKE_VERIFY_EXISTING=1, else false.
   */
  verifyExisting?: boolean;
  /**
   * The size gate's budget (size-gate.ts): the most bytes one release record a delivery path reads whole may
   * have. Absent: 12 MiB, the largest record a Worker reads whole.
   */
  maxRecordBytes?: number;
  /**
   * The cache purger. `null`: no cache is configured — live commits record
   * their invalidation as `not_required` and are done at once (nothing is
   * queued, so nothing is ever sent to a cache configured later); refreshes
   * recorded earlier for a real cache are kept pending, never acknowledged.
   * Omitted: the recording purger (tests; it records each purge in purge_log only).
   */
  purger?: Purger | null;
  settleDelayMs?: number;
  now?: () => Date;
  hooks?: PublisherHooks;
  onProgress?: (event: PublishProgress) => void;
  repository?: RepositoryOption;
  lockWaitMs?: number;
  /** Runs inside the state lease before every mutating call (the site's binding check: binding-guard.ts). */
  writeGuard?: (() => Promise<void>) | null;
  /**
   * The site's public live address (`sites[].liveUrl`). Its origin is pinned on every new intent (`live_origin`);
   * null or absent: none.
   */
  liveUrl?: string | null | undefined;
  /**
   * W2: the immutable record bytes of the ONE operation this publisher serves, shared with the
   * operation's other readers (runContentOperation: the content root's store read). Omit for a
   * publisher that serves several operations.
   */
  records?: OperationRecords | null;
  /**
   * Runs in the transaction that inserts each new intent, on its connection; a throw refuses the operation
   * (src/core/operations).
   */
  linkIntent?: ((db: DatabaseSync, intent: PublishIntent) => void) | null;
}

/**
 * An operation outcome. Committed states carry the new generation and site
 * release; failures carry `code` (and `diagnostics` for content errors).
 */
export interface PublishResult {
  accepted?: { pages: boolean; redirects: boolean };
  redirects?: import('./redirect-steps.js').RedirectReport;
  operationId: OperationId;
  kind: OperationKind;
  state: OperationState;
  generation?: number;
  siteRelease?: SiteReleaseId;
  codeRelease?: string;
  sourceRevision?: string;
  sourceRepository?: SourceRepository;
  message?: string;
  code?: string;
  diagnostics?: Diagnostic[];
  /** prepareCode: whether this call uploaded the artifact. */
  created?: boolean;
  /**
   * prepareCode: descriptor warnings (CODE_ASSET_UNDECLARED). Preview: blocks its pages show as text
   * (MARKDOWN_BLOCK_AS_TEXT).
   */
  warnings?: Diagnostic[];
  /**
   * Code promote / rollback, content publish rebased onto newer code:
   * live pages compiled with site block definitions the target code changes or lacks.
   */
  blockWarnings?: BlockDefinitionWarning[];
  /** preview/publish: the source snapshots the content was pinned with (when the caller passed them). */
  inputs?: Record<string, SourceInput>;
  /** A live commit made while no cache was configured: there is nothing to refresh. */
  invalidation?: 'not_required';
  /** Code promotion / rollback: the live site release and code it started from (the previous production release). */
  previousSiteRelease?: SiteReleaseId | null;
  previousCodeRelease?: CodeReleaseId | null;
  /** Code promotion: the request's deployment ordering sequence. */
  deploySequence?: number;
  /** Preview: the pages it left out, with why (their error diagnostics); absent when none. */
  leftOut?: SkippedPage[];
  /** Live publish: what the post-commit recheck of skipped objects found (also in `message`); absent when none. */
  objectWarnings?: ObjectWarning[];
  /** What the release, or a preview if it went live, has as a sitemap; absent: its code asks for none. */
  sitemap?: import('./sitemap-report.js').SitemapReport;
  /** The pages that `languages` of the code leaves out of their groups, by place and reason; absent: none. */
  leftOutLanguages?: import('@foliwake/release-formats/language-changes').LeftOutReport;
}

/**
 * A committed release lists objects that the post-commit recheck found gone (RELEASE_OBJECT_MISSING) or could
 * not check (RELEASE_OBJECT_RECHECK_FAILED). The commit stands; the keys are store keys (`media/<sha256>.<ext>`).
 */
export interface ObjectWarning {
  code: 'RELEASE_OBJECT_MISSING' | 'RELEASE_OBJECT_RECHECK_FAILED';
  keys: string[];
}

export interface InvalidationRun {
  /** Refresh rows whose purge the cache acknowledged in this run. */
  processed: number;
  /** Rows resolved without a purge in this run: recorded while no cache was configured. */
  notRequired?: number;
  /** Pending rows kept, not sent: they belong to a cache, and no cache is configured now. */
  held?: number;
  /** Rows still pending afterwards (-1: could not be read). */
  pending: number;
  /** Bounded wait only: the deadline passed with rows still pending. */
  timedOut?: boolean;
  /** Bounded wait only: why rows are still pending. */
  reason?: string | null;
}

/** settleInvalidation(): one operation's own cache refresh after a bounded wait. */
export interface InvalidationSettlement {
  /** The operation's state afterwards (`done` once its final refresh went through); null if it could not be read. */
  state: OperationState | null;
  /** Its refresh rows still pending (0: refreshed). */
  pending: number;
  /** Why it is still pending (the last purge error, a busy state database, or the time limit); null when refreshed. */
  reason: string | null;
}

export interface RecoverOptions {
  /** The open writes of live (operation IDs) that were confirmed; absent: all of them may be resolved. */
  liveWrites?: readonly string[] | undefined;
  /** Runs under the same state lock, once `liveWrites` was checked and before anything is changed. */
  onConfirmed?: (() => Promise<void>) | undefined;
}

export interface RecoverResult {
  operations: PublishResult[];
  invalidations: InvalidationRun;
}

/** `address-changed`: the live address is another one than the release was made for, also one that was set since. */
export interface LiveSitemapStatus {
  target: string;
  urls: number;
  none: import('@foliwake/versioned-repository/foliwake-records').SitemapNone | 'address-changed' | null;
}

export interface PublisherStatus {
  live: {
    generation: number;
    site_release: SiteReleaseId;
    content_release: ContentReleaseId;
    code_release: CodeReleaseId;
    operation: OperationId;
    committed_at: string;
    source_revision: string | null;
    source_repository: SourceRepository | null;
    /** The release before live on the chain (null: the first), and what made live (`rollback_full`: a rollback). */
    parent: SiteReleaseId | null;
    operation_kind: SiteReleaseOperationKind;
    /** Its sitemap, when its code asks for one. */
    sitemap: LiveSitemapStatus | null;
  } | null;
  preview: {
    generation: number;
    site_release: SiteReleaseId;
    content_release: ContentReleaseId;
    code_release: CodeReleaseId;
    committed_at: string;
  } | null;
  operations: Array<{
    operation_id: string;
    kind: string;
    state: OperationState;
    pages: string[];
    created_at: string;
    message: string | null;
    site_release: SiteReleaseId | null;
    generation: number | null;
    rollback_to: string | null;
    code_release: string | null;
    source_revision: string | null;
    source_repository: SourceRepository | null;
    block_warnings: BlockDefinitionWarning[];
    /** Previews: `migration` when it rebuilt every page against prepared code. */
    preview_mode: 'selected' | 'full' | 'migration' | null;
    /** A write of live whose outcome is open brings other redirects (`true` only). */
    redirects?: true;
    /** When the lists of this old operation were removed; its facts are here all the same. */
    details_removed_at?: string;
  }>;
  pendingInvalidations: number;
  /** The cache this publisher purges (`configured: false`: none; refreshes are then not required). */
  cache: { configured: boolean; target: string | null };
  /** What is pending, for each cache it is owed to. */
  pendingByCache: PendingForCache[];
}

/**
 * Which operations `status` lists: `all` (the default), or `last-migration`, at most one: the newest
 * operation that rebuilt every page against prepared code, for a caller that shows only that.
 */
export interface StatusOptions {
  operations?: 'all' | 'last-migration';
}

/** The current preview as a reviewable version (`publish --expect`). */
export interface PreviewVersion {
  site_release: SiteReleaseId;
  generation: number;
  committed_at: string;
  /** Pages the preview operation prepared (null: not recorded in this state database). */
  pages: string[] | null;
  /** Source snapshots the preview was built from (null: not recorded in this state database). */
  inputs: Record<string, SourceInput> | null;
  /** The code release the preview was rendered with (a page is its content + this code). */
  code_release: CodeReleaseId;
  /** The code release live runs now (null: no live yet); a publication of this preview needs both equal. */
  live_code_release: CodeReleaseId | null;
  /** Named by `preview --code` and not the code above: this preview cannot be published as it is. */
  prepared_for_code?: CodeReleaseId;
  /** `migration`: every page rebuilt against `code_release`, released only as this whole pair; its commit. */
  preview_update?: 'selected' | 'migration';
  source_revision?: string;
}

export interface Publisher {
  /** The current preview with what this state database recorded about it (null: no preview). */
  previewVersion(): Promise<PreviewVersion | null>;
  init(request?: CaptureRequest): Promise<PublishResult>;
  prepareCode(request?: CaptureRequest): Promise<PublishResult>;
  promoteCode(request?: PromoteRequest): Promise<PublishResult>;
  rollbackCode(request?: RollbackRequest): Promise<PublishResult>;
  publish(request?: PagesRequest): Promise<PublishResult>;
  preview(request?: PreviewRequest): Promise<PublishResult>;
  unpublish(request?: PagesRequest): Promise<PublishResult>;
  /** Removes one page from the preview by its path (unpreview.ts); live is unchanged. */
  unpreview(request?: UnpreviewRequest): Promise<PublishResult>;
  rollback(request?: RollbackRequest): Promise<PublishResult>;
  prepareMigration(request?: PrepareMigrationRequest): Promise<PublishResult>;
  commitMigration(request?: CommitMigrationRequest): Promise<PublishResult>;
  /** Reads what an automatic release of a prepared migration checks; changes nothing. */
  reviewMigration(preview: string): Promise<MigrationReview>;
  /** `operations` (default `all`): which operations the answer lists (StatusOptions). */
  status(options?: StatusOptions): Promise<PublisherStatus>;
  recover(options?: RecoverOptions): Promise<RecoverResult>;
  runInvalidations(options?: { wait?: boolean; timeoutMs?: number }): Promise<InvalidationRun>;
  /**
   * Runs only `operationId`'s own pending cache refreshes until they are done
   * or `timeoutMs` (default: settle delay + 30 s) has passed. Never throws for a
   * failing purger, a busy lease or a busy database: it reports them in `reason`.
   */
  /** `signal`: stop between passes (a pass that runs finishes first, under its lock); what is left stays pending. */
  settleInvalidation(
    operationId: OperationId,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<InvalidationSettlement>;
  // Not part of the interface: test/ops helpers.
  purgeLog(): ReturnType<PublisherDatabase['purgeLog']>;
  history(operationId: string): ReturnType<PublisherDatabase['history']>;
  invalidations(operationId: string): InvalidationRow[];
  /** The private objects the bindings of the retained channels name (src/publish/binding-retention.ts). */
  bindingRoots(): Promise<BindingRoots>;
  close(): void;
}
