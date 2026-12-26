// The public JSON of the storage graph, `foliwake.storage-graph/1`: what core answers, the CLI prints and the
// dashboard draws. No positions, absolute paths, buckets or endpoints.
import type { BoundItem } from './bound-versions.js';
import type { ChangedField } from './graph-diff.js';
import type {
  EdgeKind,
  NodeKind,
  ObjectRole,
  Presence,
  ProblemCode,
  RetentionKind,
  RetentionReason,
} from './graph-model.js';
import type { ItemNow, ItemsNowState } from './items-now.js';
import type { PresenceCounts } from './presence.js';
import type { Covered, RetentionPart } from './retention-scan.js';
import type { ResolvedSelector } from './selectors.js';
import type { StopReason } from './stop.js';

export const GRAPH_SCHEMA = 'foliwake.storage-graph/1';
export const DIFF_SCHEMA = 'foliwake.storage-graph-diff/1';

export interface PublicNode {
  id: string;
  kind: NodeKind;
  column: number;
  label?: string;
  path?: string;
  inRelease?: boolean;
  facts?: Record<string, string>;
  roles?: ObjectRole[];
  /** What the release bound, and apart from it (`now`) what the catalog says of the item today. */
  item?: BoundItem & { now?: ItemNow };
  /**
   * Source names of a data file, or the references pages name a catalog version by, as the pages' records give them:
   * the first few, and how many there are.
   */
  names?: string[];
  nameCount?: number;
  key?: string;
  presence: Presence;
  presenceBy?: 'read' | 'head';
  size?: number | null;
  contentType?: string;
  /** What keeps it: the first reasons, how many there are, and how many of each kind. */
  referencedBy?: {
    reasons: RetentionReason[];
    reasonCount: number;
    counts: Partial<Record<RetentionKind, number>>;
  };
  problems?: Array<{ code: ProblemCode }>;
}

export interface PublicEdge {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind;
  roles?: ObjectRole[];
}

/** How the release was found in the live history; `current` also for the preview. */
export type Membership = 'current' | 'proven' | 'unverified' | 'beyond-capacity' | 'broken';

export interface PublicRelease {
  siteRelease: string;
  contentRelease: string | null;
  codeRelease: string | null;
  kind: string | null;
  createdAt: string | null;
  /** When the current release went live, from the channel's ref. */
  committedAt: string | null;
  membership: Membership;
  current: boolean;
}

export type DiffState = 'complete' | 'incomplete' | 'unavailable' | 'not-requested';

export interface PublicDiff {
  schema: typeof DIFF_SCHEMA;
  /** Only a complete comparison lists anything. */
  state: DiffState;
  base: string | null;
  target: string;
  nodes: { added: string[]; removed: string[]; changed: Array<{ id: string; fields: ChangedField[] }> };
  edges: { added: string[]; removed: string[] };
  /** The removed nodes and edges, for drawing: all of them, or the comparison is not complete. */
  baseNodes: PublicNode[];
  baseEdges: PublicEdge[];
}

export interface Coverage {
  graph: {
    state: 'complete' | 'truncated' | 'incomplete';
    nodes: number;
    edges: number;
    problems: number;
    stoppedBy: StopReason | null;
  };
  presence: { state: 'complete' | 'partial' | 'unsupported'; stoppedBy: StopReason | null } & PresenceCounts;
  retention: {
    state: 'complete' | 'partial';
    live: Covered;
    preview: Covered;
    operations: Covered;
    /** Why each of the three is not covered; null: it is, or an unreadable record is why (`problems`). */
    stoppedBy: Record<RetentionPart, StopReason | null>;
    history: {
      state: 'complete' | 'partial';
      releasesScanned: number;
      checkedTo: string | null;
      stoppedBy: StopReason | null;
    };
    problems: string[];
  };
  diff: { state: DiffState };
  /** Whether the catalog told what its items are now (`item.now`); absent: the answer shows no item. */
  catalog?: { state: ItemsNowState };
  release: Membership;
}

export interface BudgetReport {
  limits: Record<string, number>;
  used: { records: number; recordBytes: number; checks: number; nodes: number; edges: number; timeMs: number };
}

export interface StorageGraph {
  schema: typeof GRAPH_SCHEMA;
  site: string;
  channel: 'live' | 'preview';
  /** Null: the request stopped before the release was read. */
  release: PublicRelease | null;
  history: { parent: string | null; child: string | null };
  selectors: ResolvedSelector[];
  nodes: PublicNode[];
  edges: PublicEdge[];
  omitted: string[];
  diff?: PublicDiff;
  coverage: Coverage;
  budget: BudgetReport;
  observedAt: string;
  cached: boolean;
  /** Only on a cached answer: what this request itself used. */
  request?: { used: BudgetReport['used'] };
}
