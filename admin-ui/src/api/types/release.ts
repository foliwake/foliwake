// API types: sync, preview and publish. Re-exported by ../types.ts.

import type { PreviewChanges } from './code-rollout';

// ------------------------------------------------------------------ sync / preview / publish

/** The selected snapshot a source's pages were read from. */
export interface SourceInput {
  snapshot: string;
  sequence: number;
  revision: string | null;
  selected_at: string;
}

/**
 * A problem for authors (src/shared/problems.ts): the file as the source names it, the page, a plain
 * message and what to do; `code` and `details` are for support. A localising client maps `code` (and
 * `facts`) to its own words and falls back to `message`/`hint`.
 */
export interface Problem {
  severity: 'error' | 'warning' | 'info';
  code: string;
  source: string | null;
  file: string | null;
  line: number | null;
  page: { title: string | null; lang: string | null; path: string | null } | null;
  /** Opens the file or its folder in the source (`facts.urlIs === 'source-folder'`: the source's folder). */
  url: string | null;
  message: string;
  hint: string | null;
  details: string | null;
  facts: Record<string, unknown>;
}

/** A page the latest preview update left out, with why. */
export interface OmittedPage {
  pageId: string | null;
  file: string;
  title: string | null;
  lang: string | null;
  path: string | null;
  problems: Problem[];
}

export interface JobStep {
  kind: 'sync' | 'preview' | 'publish';
  source?: string;
  state: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'skipped';
  code: string | null;
  message: string;
  snapshot?: string | null;
  revision?: string | null;
  siteRelease?: string | null;
  /** sync, while it reads: items read so far of those this sync reads. */
  progress?: { done: number; total: number };
  /** sync: every problem of the attempt (absent when none, and from older servers). */
  problems?: Problem[];
}

/** An author-facing preview step, reported by the operation (never advanced by a timer). */
export interface ProgressStep {
  id: 'fetching' | 'checking' | 'preparing' | 'ready';
  state: 'running' | 'done' | 'failed';
}

/** W3: a publication's delivery after its commit (src/admin/operations.ts PublishDelivery). */
export interface PublishDelivery {
  /**
   * pending: live changed, final cache refresh not acknowledged yet; complete: acknowledged; not_required: no cache.
   */
  state: 'pending' | 'complete' | 'not_required';
  committedAt: string;
  siteRelease: string | null;
  generation: number | null;
  finalAfter: string;
  completedAt: string | null;
  reason: string | null;
  /**
   * Set by the dashboard, never by the server: the job ended with its refresh pending and the durable
   * release state read later shows it finished (by `foliwake operation recover --wait`, or another process).
   * `at`: when this admin read that state; `supersededBy`: the newer live generation, if live moved on.
   */
  settled?: { at: string; supersededBy: number | null };
}

/** W3: the live release's cache refresh from the state database (src/admin/release.ts LiveDelivery). */
export interface LiveDelivery {
  operation: string | null;
  state: 'pending' | 'complete' | 'not_required' | 'unknown';
  pending: number;
  lastError: string | null;
  finalDueAt: string | null;
  pendingAll: number;
}

/** A dashboard operation (kept in the admin process's memory). */
export interface Job {
  id: string;
  site: string;
  kind: 'sync' | 'preview' | 'publish';
  sources: string[];
  pages: string[] | null;
  state: 'running' | 'succeeded' | 'failed' | 'cancelled';
  stage: string | null;
  cancellable: boolean;
  startedAt: string;
  finishedAt: string | null;
  code: string | null;
  message: string;
  /** What stopped the job, for authors (absent from older servers). */
  problems?: Problem[];
  steps: JobStep[];
  /** Preview jobs: the steps reported so far (absent from older servers). */
  progress?: ProgressStep[];
  result: {
    /** The engine's own operation (`sites.status` lists it; absent from older servers). */
    operationId?: string;
    state: string;
    siteRelease: string | null;
    generation: number | null;
    inputs: Record<string, SourceInput> | null;
    warnings: string[];
    /** Publications: their own CDN refresh after the bounded wait. */
    refresh?: 'done' | 'pending' | null;
    /** Previews: what their syncs took in, by page ID (null: no sync ran; absent from older servers). */
    changes?: PreviewChanges | null;
  } | null;
  /** Publications: set at the commit (absent from older servers). */
  delivery?: PublishDelivery | null;
  /** Previews and publications: their trace while the server exports traces (absent from older servers). */
  trace?: Trace | null;
}

/** A trace recorded with an operation or a job: its ID, and its address when the server has a trace URL template. */
export interface Trace {
  id: string;
  url?: string;
}

export interface ReleasePage {
  pageId: string;
  /** The page title (preview entry, else live); null when the page has none. */
  title: string | null;
  /** The new path (in the preview), or the live path for a page absent from the preview. */
  path: string;
  previewPath: string | null;
  livePath: string | null;
  /** Preview compared with live; `live-only`: published, not in the current preview. */
  state: 'new' | 'changed' | 'moved' | 'same' | 'live-only';
  selectable: boolean;
  source: string | null;
  /** Prepared by the preview operation (null: not recorded here). */
  previewed: boolean | null;
  /** Review links built by the server (null: none — see `ReleaseLinks.*.missing`). */
  links: { preview: string | null; live: string | null };
  /** A problem from the last preview attempt (shown next to the status, never instead of it). */
  problem: string | null;
  /** A shared part (the site's header or footer): not a page of its own (absent from older servers). */
  shared?: {
    slot: 'header' | 'footer';
    /** The pages that show it: on live (those publishing it changes), else in the preview. */
    pages: number;
    /** A preview page that shows it, where its review links lead (the home page when it does). */
    shownOn: string | null;
  } | null;
}

/** How the review links are presented (§4.3). */
export type LinkMode = 'local-no-password' | 'local-password-configured' | 'public-not-verified' | 'none';

export interface ReleaseLinks {
  mode: LinkMode;
  preview: { base: string | null; origin: 'explicit' | 'derived' | null; missing: string | null };
  live: { base: string | null; origin: 'explicit' | 'derived' | null; missing: string | null };
  /** `previewTokenEnv` is named in the configuration (says nothing about its value). */
  previewPasswordConfigured: boolean;
}

/** The last preview preparation attempt (§2.2). */
export interface PreviewAttempt {
  at: string;
  outcome: 'running' | 'succeeded' | 'failed' | 'cancelled';
  step: ProgressStep['id'] | null;
  code: string | null;
  message: string;
  /** What stopped it, for authors (absent from older servers). */
  problems?: Problem[];
  release: string | null;
  origin: 'dashboard' | 'recorded';
}

/** A reason a publication would be refused now, with the server's evidence (§5). */
export interface BlockedReason {
  code:
    'NO_PREVIEW' | 'PREVIEW_RUNNING' | 'PUBLISH_RUNNING' | 'SNAPSHOT_CHANGED' | 'CODE_CHANGED' | 'PREVIEW_UNVERIFIED';
  message: string;
  action: string;
  evidence: Record<string, string | null>;
}

/** The version a publication sends back (what the reviewer saw). */
export interface ExpectedVersion {
  preview: string;
  /** The live release beside which it was reviewed. */
  live?: string | null;
  sources: Record<string, string | null>;
}

export type ReleaseView =
  | { available: false; reason: string; selections: Record<string, SourceInput>; links?: ReleaseLinks }
  | {
      available: true;
      live: {
        release: string;
        generation: number;
        at: string;
        code: string | null;
        pages: number;
        /** It has no page beside a header and footer. Null: not known. Absent from older servers. */
        isEmpty?: boolean | null;
        /** The address of the page without which no page is live (null: there is no such page, or it is not known). */
        lastPage?: string | null;
        /** A publication of pages made it, without other redirects, over a version that has pages. */
        undoable?: boolean;
        /** Absent from older servers. */ delivery?: LiveDelivery | null;
      } | null;
      preview: {
        release: string;
        generation: number;
        at: string;
        previewed: string[] | null;
        inputs: Record<string, SourceInput> | null;
        current: boolean;
        /** The code release the preview was rendered with. */
        code: string | null;
        /** It has lookups of collections (`sites.status` tells them). Absent from older servers. */
        hasCollections?: boolean;
        /** Live runs that code; otherwise publishing this preview is refused (PUBLISH_CODE_CHANGED). */
        codeCurrent: boolean;
        /** New code waiting in this preview for its release; publishing now builds pages on live code. */
        pendingCode?: string | null;
        /** Live committed after this preview. */
        liveChangedSince: boolean;
      } | null;
      pages: ReleasePage[];
      /** Pages the current preview left out (errors) that are not listed. */
      leftOut: string[];
      /** Every page the current preview left out, with why (absent from older servers). */
      omitted?: OmittedPage[];
      selections: Record<string, SourceInput>;
      expect: ExpectedVersion | null;
      lastAttempt: PreviewAttempt | null;
      blocked: BlockedReason[];
      /** Pages fetched from the sources but not in the preview yet (null: unknown; absent from older servers). */
      waiting?: { pages: number; sources: string[] } | null;
      /**
       * Pages of the preview that show older data than there is now (a file in Media, a collection), without those
       * `waiting` counts (null: unknown; absent from older servers, and then unknown too).
       */
      dataUpdated?: string[] | null;
      links: ReleaseLinks;
    };

/** The site releases of the preview and live now; null: there is none. */
export interface SiteRefs {
  preview: string | null;
  live: string | null;
}
