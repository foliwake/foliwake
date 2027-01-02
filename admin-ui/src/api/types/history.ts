// API types: website history. Re-exported by ../types.ts.

// ---------------------------------------------------------------- website history (src/history/*)

export interface HistoryEntry {
  release: string;
  site: string;
  contentRelease: string;
  codeRelease: string;
  event:
    | 'init'
    | 'content_publish'
    | 'unpublish'
    | 'collection_withdraw'
    | 'code_release'
    | 'rollback_full'
    | 'rollback_code'
    | 'site_migration'
    | 'unknown';
  pages: string[];
  /** The collections it published, or whose versions it withdrew (`undo`: answers again). */
  collections?: string[];
  undo?: true;
  rollbackTo: string | null;
  liveFrom: string;
  timeQuality: 'exact' | 'approximate';
  liveUntil: string | null;
  requestedBy: string | null;
  generation: number | null;
  current: boolean;
}

export interface HistoryPage {
  entries: HistoryEntry[];
  next: string | null;
  head: string | null;
  domain: string;
  browsable: boolean;
  problem: string | null;
  /** Older history could not be read (missing or corrupt record); the entries above it are listed. */
  incomplete: string | null;
  availability: 'not_checked';
}

export interface HistoryAt {
  time: string;
  entry: HistoryEntry | null;
  approximate: boolean;
  reason: string | null;
}

export interface HistoryAvailability {
  state: 'available' | 'partially_unavailable' | 'unavailable';
  checkedAt: string;
  objects: number;
  problems: Array<{ object: string; problem: 'missing' | 'corrupt' | 'unreadable' }>;
}

// ---- named versions (src/history/names.ts; overnight task 2026-10-25 §D)
// A name is a label on one published version (its immutable release ID is the key):
// not a new release, branch, approval or retention guarantee.

/** One named version, as stored in the site's named-versions object. */
export interface NamedVersion {
  release: string;
  /** Plain display text (trimmed, at most `maxNameLength` characters); always rendered as text. */
  name: string;
  /** Concurrency token of this release's name (send it back as `expectedRevision`). */
  revision: string;
  namedAt: string;
  /** Publication time of the release, recorded when it was first named. */
  liveFrom: string;
  timeQuality: 'exact' | 'approximate';
  event: HistoryEntry['event'];
}

/** `GET /api/sites/:id/history/names?cursor=&limit=`: newest publication first. */
export interface NamedVersionsPage {
  versions: NamedVersion[];
  next: string | null;
  total: number;
  maxNames: number;
  maxNameLength: number;
}

/** `PUT /api/sites/:id/history/:sr/name` → 409 NAME_CONFLICT carries `currentRevision` (null: no name now). */
export interface NameResult {
  version: NamedVersion;
  changed: boolean;
}
// ---- end named versions

// ---- Worker C: compare, source links, history pages
// Additive read-only contracts (admin redesign gap map C1–C3).

/** What the comparison shows of one stored body: plain text only, never HTML. */
export interface CompareBody {
  /** Text of the stored body; paragraphs separated by a blank line. */
  text: string;
  /** The text was cut at 256 KiB. */
  truncated: boolean;
  /** Size of the stored body in bytes. */
  bytes: number;
  /** One line per section of the page; absent with no sections. */
  sections?: string[];
}

/** One stored version of a page (C1). */
export interface CompareSide extends CompareBody {
  release: string;
  path: string;
  title: string | null;
  description: string | null;
  /** Only on a page with closed blocks: its version for the readers who hold `right`; `text` is the public one. */
  full?: CompareBody & { right: string };
}

/** `GET /api/sites/:id/pages/:pageId/compare?preview=<sr>`; 409 PREVIEW_CHANGED carries `currentRelease`. */
export interface PageComparison {
  pageId: string;
  /** null: the page is not in the current preview (live only). */
  preview: CompareSide | null;
  /** null: the page is not live yet (new). */
  live: CompareSide | null;
  same: boolean;
}

export type SourceLinkReason = 'unsupported-provider' | 'no-identity' | 'list-page' | 'self-hosted-git' | 'invalid';

/** `GET /api/sites/:id/pages/:pageId/source-link` (C2). */
export interface SourceLink {
  pageId: string;
  url: string | null;
  /** google-docs, github, gitlab, drupal; another plugin ID when unsupported; null when the source is unknown. */
  provider: string | null;
  reason: SourceLinkReason | null;
}

/** `GET /api/sites/:id/history/:sr/pages?cursor=&limit=` (C3), sorted by path. */
export interface HistoryPages {
  entries: Array<{ path: string; title: string | null; openable: boolean }>;
  next: string | null;
  total: number;
  hasRoot: boolean;
}
// Names used by the workspace UI (Worker A).
export type PageCompare = PageComparison;
export type HistoryPageEntry = HistoryPages['entries'][number];
// ---- end Worker C
