// The storage graph of a few pages (`sites.storageGraph`, src/inspect/graph-json.ts): the document
// `foliwake.storage-graph/1`. The dashboard draws it and computes no storage facts of its own.

/** The most pages one request may name (src/core/sites/storage-graph-schema.ts). */
export const MAX_GRAPH_PAGES = 5;

export type GraphChannel = 'live' | 'preview';

export type StopReason =
  | 'checks'
  | 'records'
  | 'record-bytes'
  | 'graph-size'
  | 'output-size'
  | 'database'
  | 'phase-time'
  | 'time'
  | 'lanes-busy'
  | 'store-failed'
  | 'client-gone';

export type ObjectRole =
  'body' | 'markdown' | 'data-file' | 'companion' | 'reference-image' | 'image-copy' | 'uses' | 'original';

export type Presence = 'present' | 'missing' | 'failed' | 'unsupported' | 'unchecked' | 'not-applicable';

export type ProblemCode =
  | 'OBJECT_MISSING'
  | 'OBJECT_CHECK_FAILED'
  | 'OBJECT_SIZE_DIFFERS'
  | 'RECORD_MISSING'
  | 'RECORD_TOO_LARGE'
  | 'RECORD_INVALID'
  | 'RECORD_INCONSISTENT'
  | 'MERGE_CONFLICT'
  | 'PAGE_NOT_IN_RELEASE';

export type RetentionKind = 'live' | 'history' | 'preview' | 'operation' | 'migration-preview';

export interface RetentionReason {
  reason: RetentionKind;
  siteRelease?: string;
  operation?: string;
  generation?: number;
}

/** A picture of the media catalog at the version a page is bound to. */
export interface GraphItem {
  id: string;
  version: number;
  kind: string;
  ext: string;
  bytes: number;
  /** What the catalog says of it today: no part of the release. */
  now?: { title: string; path: string; version: number };
}

export interface GraphNode {
  id: string;
  kind: 'page' | 'entry' | 'record' | 'object' | 'item';
  column: number;
  label?: string;
  path?: string;
  inRelease?: boolean;
  facts?: Record<string, string>;
  roles?: ObjectRole[];
  item?: GraphItem;
  /** The first source names of a data file, or the references to an item, and how many there are. */
  names?: string[];
  nameCount?: number;
  key?: string;
  presence: Presence;
  size?: number | null;
  contentType?: string;
  /** `reasons`: the first ones; `counts`: all of them, by kind. */
  referencedBy?: {
    reasons: RetentionReason[];
    reasonCount: number;
    counts: Partial<Record<RetentionKind, number>>;
  };
  problems?: { code: ProblemCode }[];
}

export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  kind: 'record' | 'in-record' | 'body' | 'markdown' | 'lists' | 'companion' | 'uses' | 'binds' | 'original';
}

export type ChangedField = 'rendering' | 'source' | 'markdown' | 'assets' | 'path' | 'title' | 'inRelease' | 'roles';

export interface GraphDiff {
  state: 'complete' | 'incomplete' | 'unavailable' | 'not-requested';
  base: string | null;
  target: string;
  nodes: { added: string[]; removed: string[]; changed: { id: string; fields: ChangedField[] }[] };
  edges: { added: string[]; removed: string[] };
  baseNodes: GraphNode[];
  baseEdges: GraphEdge[];
}

export type Covered = 'covered' | 'incomplete' | 'unknown';

export interface GraphCoverage {
  graph: {
    state: 'complete' | 'truncated' | 'incomplete';
    nodes: number;
    problems: number;
    stoppedBy: StopReason | null;
  };
  presence: {
    state: 'complete' | 'partial' | 'unsupported';
    checkable: number;
    completed: number;
    missing: number;
    failed: number;
    /** The private records the pages name, counted apart from the files. */
    records: { total: number; present: number; missing: number; failed: number; unchecked: number };
    stoppedBy: StopReason | null;
  };
  retention: {
    state: 'complete' | 'partial';
    live: Covered;
    preview: Covered;
    operations: Covered;
    /** Why one of the three is not covered; null: it is, or an unreadable record is why. */
    stoppedBy: Record<'live' | 'preview' | 'operations', StopReason | null>;
    history: {
      state: 'complete' | 'partial';
      releasesScanned: number;
      checkedTo: string | null;
      stoppedBy: StopReason | null;
    };
    problems: string[];
  };
  /** Whether the media catalog told what its items are now; absent: the graph shows none. */
  catalog?: { state: 'read' | 'unread' | 'not-allowed' };
  release: 'current' | 'proven' | 'unverified' | 'beyond-capacity' | 'broken';
}

export interface GraphRelease {
  siteRelease: string;
  kind: string | null;
  createdAt: string | null;
  committedAt: string | null;
  current: boolean;
}

export interface StorageGraph {
  site: string;
  channel: GraphChannel;
  release: GraphRelease | null;
  history: { parent: string | null; child: string | null };
  selectors: { pageId: string | null; status: 'resolved' | 'not-in-release' | 'unresolved' | 'unknown' }[];
  nodes: GraphNode[];
  edges: GraphEdge[];
  diff?: GraphDiff;
  coverage: GraphCoverage;
  budget: { limits: Record<string, number>; used: { records: number; checks: number; timeMs: number } };
  observedAt: string;
  cached: boolean;
}

export interface StorageGraphQuery {
  site: string;
  pages: string[];
  channel: GraphChannel;
  at: string | null;
  diff: boolean;
  refresh: boolean;
}
