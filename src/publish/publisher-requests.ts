// The requests of the publisher's operations and the precommit check, moved from index.ts, which
// re-exports them.
import type { ExpectedVersion, OperationKind, SourceInput } from './db.js';
import type { Channel, CodeReleaseId, OperationId, SiteReleaseId } from './records.js';

/**
 * What a precommit check receives: the prepared commit, after every upload
 * and right before the CAS of the channel's reference. `signal` is aborted
 * when the check runs out of time.
 */
export interface PrecommitContext {
  operationId: OperationId;
  kind: OperationKind;
  channel: Channel;
  pages: string[];
  siteRelease: SiteReleaseId;
  generation: number;
  codeRelease: CodeReleaseId;
  signal: AbortSignal;
}

/**
 * An optional, bounded check run after preparation and immediately before the
 * CAS (it runs again before every CAS attempt of the operation, e.g. after a
 * rebase). A throw (or no answer within `precommitTimeoutMs`) rejects the
 * operation with PUBLISH_PRECOMMIT_REJECTED carrying the check's message;
 * nothing is published. It never runs after the CAS, so it cannot change
 * the cache refresh of a committed operation.
 */
export type PrecommitCheck = (context: PrecommitContext) => unknown;

/** Request fields are validated at run time (CLI and JS callers). */
export interface PagesRequest {
  /** Publish the table of expect.preview alongside the selected pages, or alone with pages: []. */
  includeRedirects?: boolean;
  acceptRedirectOmissions?: boolean;
  redirectReview?: string;
  pages?: string[];
  /**
   * Publish: the lookups of these collections go live as `expect.preview` has them (releases-delivery.md §3.10), with
   * the pages in one release, or alone with `pages: []`.
   */
  collections?: string[];
  requestedBy?: string | null;
  /**
   * The reviewed version for publish or for unpublish with redirects. When given, publish is
   * refused unless refs/preview.json still names `expect.preview`, the
   * source snapshots recorded for that preview equal `inputs` (and
   * `expect.sources`, when given), and every selected page renders exactly
   * as in that preview. A newer snapshot is never substituted.
   */
  expect?: ExpectedVersion | null;
  /** The selected snapshots the content root was pinned with (snapshot-mode sources; {} when none). */
  inputs?: Record<string, SourceInput> | null;
  /** Publish only: the precommit check (see PrecommitCheck). */
  precommit?: PrecommitCheck | null;
  /** Bound of one precommit run in ms (default DEFAULT_PRECOMMIT_TIMEOUT_MS). */
  precommitTimeoutMs?: number;
  /** The live site release the caller saw (see RollbackRequest). */
  expectLive?: string | null;
}

export interface PreviewRequest {
  /** Refresh the table even in a selected-page preview. */
  includeRedirects?: boolean;
  /** Omitted or null: every page without errors. */
  pages?: string[] | null;
  /**
   * Renew the lookups of these collections (releases-delivery.md §3.10) with the selected pages, or alone without
   * `pages`; the other lookups stay as the current preview has them. Omitted: a full preview renews all of them.
   */
  collections?: string[];
  /**
   * A prepared code release to compile against instead of live code, so a page can use a template
   * or site block that only this code has so far. Delivery code stays what it was: the preview host
   * keeps live code and a branch host its selected code, and each validates the pair it serves.
   */
  compilationCode?: string | null;
  /**
   * Preview-preserve: the preview site release (refs/preview.json) the caller read BEFORE it
   * pinned or materialised the content root this publisher reads (null: there was no preview).
   * A selected update drops a kept entry whose page is missing from the content root only when
   * this preview held exactly that entry. Omitted: the publisher cannot know how old its
   * content root is, so nothing is dropped for being missing (kept, recorded as kept_newer).
   */
  pinnedBase?: string | null;
  requestedBy?: string | null;
  /** The selected snapshots the content root was pinned with; recorded with the preview. */
  inputs?: Record<string, SourceInput> | null;
  /** The precommit check before the preview CAS (see PrecommitCheck). */
  precommit?: PrecommitCheck | null;
  precommitTimeoutMs?: number;
}

/** The first step of a whole-site migration. Every live page is rebuilt unless named in `remove`. */
export interface PrepareMigrationRequest {
  /** The prepared code release to migrate to (cd_<64 hex>). */
  codeRelease?: string;
  /** Pages in the sources that are not live and should be: the only unpublished pages that join. */
  add?: string[];
  /** Live pages that leave the site with the migration. */
  remove?: string[];
  /**
   * Read the lookups of these collections again. The others are live's data under the new code; one that the code cannot
   * read refuses the migration.
   */
  collections?: string[];
  /** The commit the code was prepared from, recorded on the preview (default: its only known one). */
  sourceRevision?: string | null;
  requestedBy?: string | null;
  /** The selected snapshots the content root was pinned with; recorded with the preview. */
  inputs?: Record<string, SourceInput> | null;
}

/** The second step: the reviewed preview goes live as it is, or not at all. */
export interface CommitMigrationRequest {
  /**
   * The lookups of these collections go live as the reviewed preview has them: new data, for who may publish. The others
   * are live's data under the new code.
   */
  collections?: string[];
  /** A code-only grant cannot replace the live redirect table. */
  mayPublishRedirects?: boolean;
  acceptRedirectOmissions?: boolean;
  /** The site release `prepareMigration` answered, as reviewed. */
  preview?: string;
  /** `git:<40 hex>` or a bare 40-hex SHA; required when several revisions prepared the code. */
  sourceRevision?: string | null;
  /** Deployment ordering, as in PromoteRequest. */
  sequence?: unknown;
  requestedBy?: string | null;
}

/** Versions of a lookup to withdraw (releases-delivery.md §3.10), or with `undo` to answer again. */
export interface WithdrawRequest {
  collection?: string;
  /** Each one was live (`cp_<64 hex>`). One that is as asked already is passed over. */
  versions?: string[];
  undo?: boolean;
  requestedBy?: string | null;
  /** The live site release the versions were chosen on. Required: a withdrawal never rebases over another change. */
  expectLive?: string | null;
}

export interface RollbackRequest {
  to?: string;
  requestedBy?: string | null;
  /**
   * The live site release the caller saw: refused (PUBLISH_SUPERSEDED) when live is another one, also when it changes
   * before the CAS.
   */
  expectLive?: string | null;
}

export interface CaptureRequest {
  rev?: string;
  requestedBy?: string | null;
  /** Per-call repository binding; overrides the publisher's `repository` option. */
  repository?: unknown;
}

export interface PromoteRequest {
  codeRelease?: string;
  /** `git:<40 hex>` or a bare 40-hex SHA; required when several revisions prepared the code ID. */
  sourceRevision?: string | null;
  requestedBy?: string | null;
  /**
   * Deployment ordering (positive safe integer, e.g. the CI run id of the main push): refused as PUBLISH_SUPERSEDED
   * when live code was already promoted with a higher sequence (or the same one for other code), so a delayed older
   * run never replaces a newer deployment. A newer sequence for the code that is already live records itself with a
   * new site release (same content and code). Omitted: no ordering (manual promotion).
   */
  sequence?: unknown;
  /** The live site release the caller saw (see RollbackRequest). */
  expectLive?: string | null;
}
