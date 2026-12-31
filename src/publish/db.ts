// SQLite workflow state (releases contract §3.5, §8.4, §11): intents, their
// state history, the durable invalidation queue and the purge audit log.
// The origin never reads this database. The intent types and the database interface are here; the
// rows and their guards are in db-rows.ts, the queries in db-intents.ts, db-invalidations.ts and
// db-provenance.ts.
import type { IntentFacts } from './intent-facts.js';
import type { PageEvidence } from '../bindings/evidence.js';
import type { CompilationPolicy } from './compilation-policy.js';
import type { DialectBasis } from './dialects.js';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { BlockDefinitionWarning } from './code.js';
import { rollBack } from '../shared/sqlite-transaction.js';
import { intentWrites, metaQueries, operationReads, previewReads, statementCache } from './db-intents.js';
import type { OnIntentInserted } from './db-intents.js';
import { invalidationQueries, purgeLogQueries } from './db-invalidations.js';
import { provenanceQueries } from './db-provenance.js';
import type {
  HistoryRow,
  InvalidationPhase,
  InvalidationRow,
  OperationRow,
  OperationState,
  PurgeLogEntry,
  PurgeLogInput,
} from './db-rows.js';
import { createSchema } from './db-schema.js';
import type { Digest } from '../shared/canonical.js';
import { useWal } from '../shared/sqlite-wal.js';
import type { StoreToken } from '../store/types.js';
import type {
  Channel,
  CodeReleaseId,
  ContentEntry,
  ContentReleaseId,
  OperationId,
  SiteReleaseId,
  SourceRepository,
} from './records.js';
import type { RetainedEntry } from './retained-entry.js';
import type { LinkedFile } from './catalog-files.js';
import type { RecordGateEvidence } from './size-gate.js';
import type { ExpectedVersion, SkippedPage, SourceInput } from './intent-parts.js';

export type { RetainedEntry } from './retained-entry.js';
export type { ExpectedVersion, SkippedPage, SourceInput } from './intent-parts.js';
export { isOperationState, parseUrlList } from './db-rows.js';
export type {
  CommittedState,
  HistoryRow,
  InvalidationPhase,
  InvalidationRow,
  InvalidationRowState,
  OperationRow,
  OperationState,
  PurgeLogEntry,
  PurgeLogInput,
} from './db-rows.js';

// ---------------------------------------------------------------- intents (contract §3.5)

/** Operation kinds of the publisher (`code_prepare` and `recovery_purge` never write a ref). */
export type OperationKind =
  | 'content_publish'
  | 'unpublish'
  | 'rollback_full'
  | 'code_release'
  | 'rollback_code'
  | 'code_prepare'
  | 'preview'
  | 'recovery_purge'
  | 'site_migration';

/** One selected page of a content operation; `base_path` is absent in intents written before it existed. */
export interface SelectedPage {
  page_id: string;
  base_entry: Digest | 'absent';
  base_path?: string | null;
  snapshot_entry: Digest | 'absent';
}

/** A pinned page version of a content publish or preview. */
export interface SnapshotEntry {
  page_id: string;
  path: string;
  entry: ContentEntry;
  /** A page with a binding: what its uses were validated under (structured-content.md §6.5). */
  evidence?: PageEvidence;
}

/** The ref the operation started from (`code_release` for code operations). */
export interface IntentBase {
  generation: number;
  site_release: SiteReleaseId | null;
  ref_token: StoreToken | null;
  code_release?: CodeReleaseId | null;
}

export interface IntentTarget {
  generation: number;
  content_release: ContentReleaseId;
  code_release: CodeReleaseId;
  site_release: SiteReleaseId;
}

export type IntentInvalidationState = 'not_started' | 'pending' | 'acknowledged' | 'not_required';

export interface IntentInvalidation {
  urls: string[];
  all_html: boolean;
  /**
   * Query index: every non-immutable response
   * of the site (HTML, index JSON, sitemap, negative 404s), queued by recovery
   * without a database (§11). Absent: false (intents from before it).
   */
  all_mutable?: boolean;
  state: IntentInvalidationState;
  attempts: number;
  /**
   * The cache decision of a live commit, stored with the intent before its
   * CAS (contract §8.4) and used by whichever publisher completes the commit:
   * the cache's target (e.g. `varnish http://127.0.0.1:8090`, never a
   * credential) — refresh rows are queued for it; null — no cache was
   * configured, nothing is queued. Absent: an intent from before this field
   * existed (or not a live commit); a live commit then queues refresh rows
   * with no target, treated as a real cache's refresh.
   */
  cache?: string | null;
  /**
   * A site with several caches: each one's target, and `cache` names them together. Each has refresh rows
   * of its own, and the operation is done when the last of them is acknowledged.
   */
  caches?: string[];
}

/**
 * A publisher operation as stored in `operations.intent` (plus `state`,
 * `created_at` and `message` from their columns). Fields are added as the
 * operation advances; optional ones are absent until then.
 */
export interface PublishIntent {
  operation_id: OperationId;
  kind: OperationKind;
  site: string;
  /** null for code_prepare (no channel). */
  channel: Channel | null;
  requested_by: string | null;
  pages: string[];
  selected: SelectedPage[];
  base: IntentBase | null;
  target: IntentTarget | null;
  rebase_count: number;
  invalidation: IntentInvalidation | null;
  /** As requested: a site release ID (rollback_full) or code release ID (rollback_code); validated by the operation. */
  rollback_to: string | null;
  /** Unpublish, rollback: the live site release the request expected; a newer live refuses it, it never rebases over it. */
  expect_live?: string | null;
  init: boolean;
  state: OperationState;
  created_at?: string;
  message?: string | null;
  error_code?: string | null;
  /** The exact CAS body, fixed before the CAS (§3.5). */
  cas_body?: string;
  committed_at?: string;
  snapshot?: SnapshotEntry[];
  /** As requested (validated by the operation) or as captured. */
  code_release?: string | null;
  source_revision?: string | null;
  source_repository?: SourceRepository;
  rollback_site_release?: SiteReleaseId;
  /** promoteCode: the request's deployment ordering sequence (PromoteRequest.sequence). */
  deploy_sequence?: number;
  /** promoteCode / rollbackCode: the code_sequence the new site release records (carried or new). */
  code_sequence?: number;
  live_base?: { generation: number; site_release: SiteReleaseId };
  skipped?: string[];
  /** Why each page of `skipped` was left out (same order): its file, page facts and error diagnostics. Absent from older intents. */
  skipped_problems?: SkippedPage[];
  created?: boolean;
  reconciled_through?: SiteReleaseId;
  unexplained?: SiteReleaseId[];
  /** Preview — the source snapshots it was built from; publish — the selections it was pinned with. */
  inputs?: Record<string, SourceInput>;
  /** Publish — the reviewed version the request expected. */
  expect?: ExpectedVersion;
  /**
   * Preview / content publish: the code release whose
   * block definitions the content was compiled against — live code when the
   * operation started. Saved before preparation and never changed (a rebase
   * changes `target.code_release`, not this). Absent on intents from before it.
   */
  compilation_code_release?: CodeReleaseId;
  /** The settings of that code for all pages; absent on intents from before it (operation-policy.ts). */
  compilation_policy?: CompilationPolicy;
  /**
   * Preview: the code release named by `preview --code`. Goes into the preview site release
   * as `prepared_for_code` when it differs from the code the release records, also on a rebase.
   */
  preview_code?: CodeReleaseId;
  /**
   * Warnings of the target: live pages compiled with site block
   * definitions the target code changes or lacks (code release / rollback, a
   * content publish rebased onto newer code). Replaced whenever the target is
   * rebuilt; returned with the result, also after recovery.
   */
  block_warnings?: BlockDefinitionWarning[];
  /**
   * What the size gate measured, and under which budget, saved before `commit_pending`. Recovery resends the
   * reference write on this evidence; without it, or under another budget, it measures again.
   */
  record_gate?: RecordGateEvidence;
  /**
   * The files of the media catalog that the composed release links, saved before `commit_pending`; absent when it links
   * none. Recovery checks them again before it resends the reference write (catalog-file-checks.ts).
   */
  linked_files?: LinkedFile[];
  /**
   * Preview only (preview-preserve): what the request asked for. `selected` —
   * explicit pages: replace those pages in the current preview and keep its
   * other entries (src/publish/index.ts composePreview); `full` — every page
   * (the live-plus-prepared rebuild). Absent: an intent written before this
   * field existed; it is never rebased (a lost CAS ends in `conflict`).
   */
  refresh_redirects?: boolean;
  /** Live operation: the prepared release has other redirects than the live one it replaces (`true` only). */
  changes_redirects?: true;
  previous_redirects?: string;
  redirect_activation?: true;
  redirect_urls?: string[];
  redirect_base?: string | null;
  redirect_requested?: true;
  redirect_omissions_digest?: string;
  redirect_occupied_digest?: string;
  redirect_omissions?: import('./redirect-review.js').OmissionGroup[];
  redirect_report?: import('./redirect-steps.js').RedirectReport;
  redirect_selection?: import('./redirect-steps.js').RedirectSelection;
  preview_mode?: 'selected' | 'full' | 'migration';
  /** Preview `selected`: page IDs of every page in the pinned content root (see `preview_pinned_base` for when an absent page is dropped). */
  source_pages?: string[];
  /**
   * Preview `selected`: the preview site release the CALLER read before it pinned or materialised
   * the content root (PreviewRequest.pinnedBase; null: there was none). Never changed by a rebase;
   * used only when it is the base preview or a committed ancestor of it. A base-preview entry whose page is missing
   * from `source_pages` is dropped only when this preview already held that exact entry — then
   * its absence from the later pin shows the page was removed. An entry that a newer preview
   * introduced or changed (after this pin) is kept as it is: an older pin proves nothing about it.
   * Absent (no pinnedBase given, or an intent from before this field): nothing is dropped for being missing.
   */
  preview_pinned_base?: SiteReleaseId | null;
  /** Preview: the pages of its content that have a binding (structured-content.md §6.5); absent when none has. */
  bound_pages?: string[];
  /** Preview `selected`: entries kept although their page is missing from `source_pages`, because they are newer than the pin. */
  kept_newer?: string[];
  /** What kept entries are compared against (dialects.ts); absent on operations from before it. */
  dialect_basis?: DialectBasis;
  /** Migration commit: the reviewed preview and the live release it was prepared from. */
  migration?: { preview: SiteReleaseId; live_site_release: SiteReleaseId };
  /** Preview `selected`: each prepared page as the base preview had it (`absent` when it had none), checked again on a rebase. */
  preview_selected?: SelectedPage[];
  /** Preview `selected`: entries kept from the base preview, with where they were prepared (never relabelled as prepared now). */
  retained?: RetainedEntry[];
  /** Preview `selected`: base preview entries not kept because their page is no longer in any source (they follow live again). */
  dropped?: string[];
  /** Preview `selected` (unpreview.ts): pages whose base preview entry is removed, not kept (they follow live again). */
  unpreview?: string[];
  /**
   * Query index sitemap (query-index.md §3): the canonical origin read once when
   * the operation was created (null: none configured). Every (re)build of this
   * operation's site release uses it. Absent: an intent from before it (no sitemap).
   */
  sitemap_origin?: string | null;
  /**
   * The origin of the site's live address (`liveUrl`), read once when the operation was created, for the sitemap that
   * site.yaml asks for. Nothing reads it yet. Absent: none was configured, or an intent from before it.
   */
  live_origin?: string;
  /**
   * The request carried a precommit check. Every CAS of this intent needs it:
   * a commit attempt without the check (recovery rebuilding the target after
   * a lost CAS) is rejected instead of committing unchecked.
   */
  precommit?: boolean;
}

/** An intent before insertIntent records its first state. */
export type NewIntent = Omit<PublishIntent, 'state'>;

/** The publisher's view of its state database. */
export interface PublisherDatabase {
  readonly raw: DatabaseSync;
  transaction<T>(fn: () => T): T;
  getMeta(key: string): string | null;
  setMeta(key: string, value: string | null): void;
  insertIntent(
    intent: NewIntent,
    state: OperationState,
    at: string,
    message?: string | null,
  ): asserts intent is PublishIntent;
  /** Persists the intent body; with `state`, also records a transition. */
  saveIntent(intent: PublishIntent, at: string, state?: OperationState | null, message?: string | null): void;
  /** Persists the intent body only: no state transition, `updated_at` unchanged (evidence recorded mid-step). */
  saveIntentBody(intent: PublishIntent): void;
  /** The whole intent, to recover, change or save it; throws OPERATION_DETAILS_REMOVED when its lists are gone. */
  loadIntent(operationId: string): PublishIntent | null;
  /** What a finished operation says of itself, also without its lists. */
  loadIntentFacts(operationId: string): IntentFacts | null;
  /** Its state alone; the intent is not read. */
  operationState(operationId: string): OperationState | null;
  intentsInStates(states: readonly OperationState[]): PublishIntent[];
  /** The newest committed preview operation whose target is `siteRelease` (one indexed row). */
  committedPreview(siteRelease: string): IntentFacts | null;
  /** Whether one exists; its body is not read. */
  hasCommittedPreview(siteRelease: string): boolean;
  allOperations(): OperationRow[];
  /** The newest operation whose intent has `preview_mode: migration`, or null: one row, through an index. */
  newestMigrationOperation(): OperationRow | null;
  history(operationId: string): HistoryRow[];
  enqueueInvalidation(request: {
    operationId: OperationId;
    phase: InvalidationPhase;
    urls: readonly string[];
    allHtml: boolean;
    allMutable?: boolean;
    dueAt: number;
    target: string | null;
  }): void;
  dueInvalidations(nowMs: number): InvalidationRow[];
  pendingInvalidations(): InvalidationRow[];
  invalidationsFor(operationId: string): InvalidationRow[];
  ackInvalidation(id: number, at: string): void;
  retryInvalidation(id: number, dueAt: number, error: string): void;
  /** The rows of one cache for this operation: its final purge covers its earlier one. */
  skipPendingInvalidations(operationId: string, target: string | null): void;
  /** Lets one operation hold a row per cache. Rebuilds the table once; only a site with several caches needs it. */
  allowRefreshRowsPerCache(): void;
  /** Marks every pending row of the operation `not_required` (no purge is sent). */
  resolvePendingNotRequired(operationId: string, at: string): number;
  recordProvenance(record: {
    codeRelease: CodeReleaseId;
    sourceRevision: string;
    operationId: OperationId;
    at: string;
    sourceRepository?: SourceRepository | null;
  }): void;
  provenanceRepository(codeRelease: CodeReleaseId, sourceRevision: string): SourceRepository | null;
  provenanceOf(codeRelease: CodeReleaseId): string[];
  logPurge(entry: PurgeLogInput): void;
  purgeLog(): PurgeLogEntry[];
  close(): void;
}

/** `onIntentInserted`: runs in the transaction that inserts an intent, on its connection (a throw rolls it back). */
export function openDatabase(
  dbPath: string,
  onIntentInserted?: (db: DatabaseSync, intent: PublishIntent) => void,
): PublisherDatabase {
  if (dbPath !== ':memory:') mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  const db = new DatabaseSync(dbPath);
  // Another process that opens the database at the same time waits for a bounded time.
  useWal(db, () => {
    db.exec('PRAGMA synchronous = FULL');
    createSchema(db);
  });
  return wrap(db, onIntentInserted);
}

function wrap(db: DatabaseSync, onIntentInserted?: OnIntentInserted): PublisherDatabase {
  const statements = statementCache(db);
  let depth = 0;
  function transaction<T>(fn: () => T): T {
    if (depth > 0) return fn();
    db.exec('BEGIN IMMEDIATE');
    depth++;
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      rollBack(db);
      throw error;
    } finally {
      depth--;
    }
  }

  return {
    raw: db,
    transaction,
    ...metaQueries(statements),
    ...intentWrites(db, statements, transaction, onIntentInserted),
    ...operationReads(db, statements),
    ...previewReads(statements),
    ...invalidationQueries(db, statements, transaction),
    ...provenanceQueries(statements, transaction),
    ...purgeLogQueries(statements),
    close() {
      db.close();
    },
  };
}
