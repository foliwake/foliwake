// API types: code rollout through preview. Re-exported by ../types.ts.

// -------------------------------------------------------------- code rollout through preview (GET
// /api/sites/:id/code-rollout)

export interface CodeRolloutResult {
  operationId: string;
  state: string;
  code: string | null;
  message: string | null;
  siteRelease: string | null;
  generation: number | null;
  codeRelease: string | null;
  diagnostics: {
    code: string;
    severity: 'error' | 'warning';
    file: string;
    line: number;
    column: number;
    message: string;
  }[];
  warnings: string[];
  delivery: { state: 'done' | 'pending' | 'not_required'; reason: string | null } | null;
}

export type CodeRolloutView =
  CodeRolloutReady | { available: false; code: string; reason: string; run: CodeRolloutReady['run'] };

export interface CodeRolloutReady {
  available: true;
  /**
   * Live; `sourceRevision`: the commit live's code came from (also under content publications); `kind`: the operation
   * that made it.
   */
  live: {
    siteRelease: string;
    codeRelease: string;
    sourceRevision: string | null;
    committedAt: string;
    kind?: string | null;
    generation: number;
    /** Pages of their own; with none, every address answers «not found». Null: not known. */
    pages: number | null;
    /** The sitemap the site code asks for; `none`: why there is none. Null: it asks for none. */
    sitemap?: { target: string; urls: number; none: string | null } | null;
  } | null;
  /** Settings of the site that mean nothing any more, and what to do instead. */
  notes?: string[];
  /** The preview that this was read with. */
  preview?: string | null;
  /** The version before live, when it has other code: that code and the commit it came from. */
  rollbackTarget?: {
    siteRelease: string;
    codeRelease: string | null;
    sourceRevision: string | null;
    createdAt: string | null;
    kind: string | null;
    /** Pages of their own, as of `live`: going back to a version without any takes the site offline. */
    pages: number | null;
  } | null;
  /** The content preview was prepared with other code than live (not new code waiting: that is `pending`). */
  previewOnOtherCode?: boolean;
  /** New code waiting in preview with every page rebuilt against it. */
  pending: {
    codeRelease: string;
    sourceRevision: string | null;
    previewRelease: string;
    preparedAt: string;
    liveCodeRelease: string | null;
  } | null;
  lastAttempt: {
    operationId: string;
    state: string;
    message: string | null;
    codeRelease: string | null;
    sourceRevision: string | null;
    at: string;
  } | null;
  rollbackTo: string | null;
  /** Live is itself a rollback: no implicit one step back (name a release instead). */
  liveIsRollback: boolean;
  /** The site's `codeRelease`: `auto` releases a deploy when its checks pass; `manual` waits for Release. */
  mode?: 'auto' | 'manual';
  /** The last `code deploy` (null: none recorded on this server). */
  lastDeploy?: {
    result: 'released' | 'prepared' | 'failed';
    mode: 'auto' | 'manual';
    revision: string;
    codeRelease: string | null;
    previewRelease: string | null;
    siteRelease: string | null;
    code: string | null;
    reason: string | null;
    gates: { gate: string; ok: boolean; detail: string }[];
    at: string;
  } | null;
  /** What the release changes besides the code, read from exactly these releases; null when it could not be read. */
  pages: {
    previewRelease: string;
    liveRelease: string;
    total: number;
    changedSinceLive: string[];
    newOnSite: string[];
    leaving: string[];
    withProblems: { page: string; problems: string[] }[];
  } | null;
  run: {
    kind: 'release' | 'rollback';
    startedAt: string;
    finishedAt?: string;
    result?: CodeRolloutResult;
    error?: { code: string; message: string };
  } | null;
}

/**
 * The branch previews the engine knows, newest first (GET /api/sites/:id/code-rollout/branches): read apart
 * from the code rollout view: up to three store reads per branch.
 */
export type CodeRolloutBranches =
  | {
      available: true;
      items: {
        branch: string;
        isDefault: boolean;
        codeRelease: string;
        sourceRevision: string | null;
        updatedAt: string;
        url: string | null;
      }[];
    }
  | { available: false; reason: string };

/** A preview job's structured result (`result.changes`, design 2026-11-13 §8.2). */
export interface PreviewChanges {
  changed: string[];
  added: string[];
  removed: string[];
  deferred: Array<{ pageId: string; file: string; message: string }>;
  affected: string[];
  /** What the pages were compared with: the previous preview, live, or nothing (absent from older servers). */
  against?: 'preview' | 'live' | 'nothing';
}

/** `GET /api/sites/:id/pending`: edits waiting in the sources (read-only, cached 25 s on the server). */
export interface PendingChange {
  nativeId: string;
  pageId: string | null;
  path: string;
  kind: 'changed' | 'new' | 'removed' | 'unknown';
  modifiedAt: string | null;
  /** Display name only (untrusted plain text, ≤ 80 characters; never stored). */
  modifiedBy: { name: string } | null;
  /** A table that collections read, not a page (absent: a page). */
  table?: true;
}

export interface SourcePendingView {
  source: string;
  status: 'ok' | 'busy' | 'unavailable' | 'unsupported';
  code: string | null;
  reason: string | null;
  checkedAt: string;
  retryAfterMs: number | null;
  counts: { changed: number; new: number; removed: number; unknown: number };
  changes: PendingChange[];
}

export interface PendingView {
  site: string;
  checkedAt: string;
  sources: SourcePendingView[];
}

/** Where a site's preview and live are, and the selected snapshots of its sources. */
export interface SiteRefs {
  /** Null while the storage cannot be read. */
  refs: { preview: string | null; live: string | null } | null;
  selected: Record<string, string>;
}
