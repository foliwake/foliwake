// The working graph of an inspection: nodes with everything the build learns about them. Sources describe nodes
// (graph-sources.ts), the builder merges them by ID, presence and retention fill them in, and graph-project.ts turns
// them into the public JSON. Nothing here reads storage.
import { isDeepStrictEqual } from 'node:util';

import type { ContentEntry } from '../publish/records.js';
import type { BoundItem } from './bound-versions.js';
import type { TargetRef } from './keys.js';
import type { SourceEdge, SourceNode } from './sink.js';

/** `item`: one version of a media catalog item, as a page is bound to it. */
export type NodeKind = 'page' | 'entry' | 'record' | 'object' | 'item';

/** What a page uses an object as. Precedence for a node with several roles: the order of ROLE_ORDER. */
export type ObjectRole =
  'body' | 'markdown' | 'data-file' | 'companion' | 'reference-image' | 'image-copy' | 'uses' | 'original';

export const ROLE_ORDER: readonly ObjectRole[] = Object.freeze([
  'body',
  'markdown',
  'data-file',
  'companion',
  'reference-image',
  'image-copy',
  'uses',
  'original',
]);

/** `binds`: a page record → a catalog version; `original`: that version → its file. */
export type EdgeKind =
  'record' | 'in-record' | 'body' | 'markdown' | 'lists' | 'companion' | 'uses' | 'binds' | 'original';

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

/** Why an object is kept: one retained channel that references it. */
export interface RetentionReason {
  reason: RetentionKind;
  siteRelease?: string;
  operation?: string;
  generation?: number;
}

export interface GraphNode extends SourceNode {
  kind: NodeKind;
  column: number;
  label: string | null;
  path: string | null;
  /** Page nodes only: whether the release has the page. */
  inRelease: boolean | null;
  /** Digests of an entry, compared between releases. */
  facts: Record<string, string>;
  /** Source names the records give a data file; the references authors wrote to a catalog version. */
  names: Set<string>;
  roles: Set<ObjectRole>;
  problems: Set<ProblemCode>;
  target: TargetRef | null;
  presence: Presence;
  presenceBy: 'read' | 'head' | null;
  size: number | null;
  contentType: string | null;
  /** The size its record gives an original; null: no record gives one. */
  expectedSize: number | null;
  /** Item nodes only: what the release bound, and the key of the file its record names. */
  item: BoundItem | null;
  originalKey: string | null;
  reasons: RetentionReason[];
  /** How many there are of each kind, also those not kept in `reasons`. */
  reasonCounts: Partial<Record<RetentionKind, number>>;
  /** The page's record, for the sources that expand it; never projected. */
  entry: ContentEntry | null;
}

export interface GraphEdge extends SourceEdge {
  kind: EdgeKind;
  roles: Set<ObjectRole>;
}

type NodeInput = Pick<GraphNode, 'id' | 'kind' | 'column'> & Partial<GraphNode>;

export function graphNode(input: NodeInput): GraphNode {
  return {
    label: null,
    path: null,
    inRelease: null,
    facts: {},
    names: new Set(),
    roles: new Set(),
    problems: new Set(),
    target: null,
    presence: 'not-applicable',
    presenceBy: null,
    size: null,
    contentType: null,
    expectedSize: null,
    item: null,
    originalKey: null,
    reasons: [],
    reasonCounts: {},
    entry: null,
    ...input,
  };
}

/** A stored object: one node per key, whoever names it. */
export function objectNode(target: TargetRef, column: number, input: Partial<GraphNode> = {}): GraphNode {
  const kind = input.kind ?? 'object';
  return graphNode({ ...input, id: objectId(target.key), kind, column, target, presence: 'unchecked' });
}

export const pageId = (id: string): string => `page:${id}`;
export const entryId = (id: string): string => `entry:${id}`;
export const itemNodeId = ({ id, version }: BoundItem): string => `item:${id}@${version}`;
export const objectId = (key: string): string => `object:${key}`;

export function graphEdge(from: string, to: string, kind: EdgeKind, roles: Iterable<ObjectRole> = []): GraphEdge {
  return { id: `${from}→${to}#${kind}`, from, to, kind, roles: new Set(roles) };
}

function addAll<T>(kept: Set<T>, again: Iterable<T>): void {
  for (const item of again) kept.add(item);
}

/** One scalar fact of a node named twice: the first is kept, a different one is a conflict. */
function mergeScalar(kept: GraphNode, again: GraphNode, field: 'label' | 'path'): void {
  if (again[field] === null || again[field] === kept[field]) return;
  if (kept[field] === null) kept[field] = again[field];
  else kept.problems.add('MERGE_CONFLICT');
}

/** What releases say of one version never differs; when it does, that is a conflict. */
function mergeVersion(kept: GraphNode, again: GraphNode): void {
  if (again.expectedSize !== null) kept.expectedSize ??= again.expectedSize;
  const sameSize = again.expectedSize === null || kept.expectedSize === again.expectedSize;
  const sameFile = kept.originalKey === again.originalKey;
  if (!sameSize || !sameFile || !isDeepStrictEqual(kept.item, again.item)) kept.problems.add('MERGE_CONFLICT');
}

/** The same node described again: roles, names and problems are united, scalar facts never overwritten. */
export function mergeNode(kept: SourceNode, again: SourceNode): void {
  const [node, more] = [kept as GraphNode, again as GraphNode];
  addAll(node.roles, more.roles);
  addAll(node.names, more.names);
  addAll(node.problems, more.problems);
  mergeScalar(node, more, 'label');
  mergeScalar(node, more, 'path');
  mergeVersion(node, more);
}

export function mergeEdge(kept: SourceEdge, again: SourceEdge): void {
  addAll((kept as GraphEdge).roles, (again as GraphEdge).roles);
}

/** The roles of a node or edge in their precedence: the first one names it. */
export const rolesInOrder = (roles: ReadonlySet<ObjectRole>): ObjectRole[] => ROLE_ORDER.filter((r) => roles.has(r));
