// The answer of an inspection, from the state of its build at the moment of the answer: the public JSON and the
// coverage of each section. What was not done is said so; nothing unread becomes "missing", "removed" or "not
// referenced". It is whole here: what of it fits the output limit, and what a site keeps private, is decided where
// every answer leaves (public-answer.ts).
import type { RequestBudget } from './budget.js';
import {
  type BudgetReport,
  type Coverage,
  DIFF_SCHEMA,
  GRAPH_SCHEMA,
  type PublicDiff,
  type PublicEdge,
  type PublicNode,
  type StorageGraph,
} from './graph-json.js';
import { type GraphEdge, type GraphNode, rolesInOrder } from './graph-model.js';
import type { BuildState } from './graph-state.js';
import { presenceCounts } from './presence.js';
import type { RetentionPart } from './retention-scan.js';
import type { StopReason } from './stop.js';

export interface ProjectionInput {
  site: string;
  channel: 'live' | 'preview';
  state: BuildState;
  budget: RequestBudget;
  /** The build stop, when the build did not end by itself. */
  stoppedBy: StopReason | null;
  observedAt: string;
}

/** Source names shown of one object: a file of many names is one node, so its names need a bound of their own. */
const MAX_NAMES = 16;

function firstOf<T>(items: Iterable<T>, limit: number): T[] {
  const first: T[] = [];
  for (const item of items) {
    if (first.length >= limit) break;
    first.push(item);
  }
  return first;
}

function referencedBy({ reasons, reasonCounts }: GraphNode): NonNullable<PublicNode['referencedBy']> {
  const reasonCount = Object.values(reasonCounts).reduce((sum, count) => sum + count, 0);
  return { reasons, reasonCount, counts: reasonCounts };
}

function objectFields(node: GraphNode): Partial<PublicNode> {
  if (node.target === null) return {};
  return { key: node.target.key, size: node.size, referencedBy: referencedBy(node) };
}

function nameFields({ kind, names }: GraphNode): Partial<PublicNode> {
  if (names.size === 0) return {};
  // References come from records that answer in any order.
  const ordered = kind === 'item' ? [...names].sort() : names;
  return { names: firstOf(ordered, MAX_NAMES), nameCount: names.size };
}

export function publicNode(node: GraphNode): PublicNode {
  return {
    id: node.id,
    kind: node.kind,
    column: node.column,
    ...(node.label === null ? {} : { label: node.label }),
    ...(node.path === null ? {} : { path: node.path }),
    ...(node.inRelease === null ? {} : { inRelease: node.inRelease }),
    ...(Object.keys(node.facts).length === 0 ? {} : { facts: node.facts }),
    ...(node.roles.size === 0 ? {} : { roles: rolesInOrder(node.roles) }),
    ...(node.item === null ? {} : { item: { ...node.item } }),
    ...nameFields(node),
    ...objectFields(node),
    presence: node.presence,
    ...(node.presenceBy === null ? {} : { presenceBy: node.presenceBy }),
    ...(node.contentType === null ? {} : { contentType: node.contentType }),
    ...(node.problems.size === 0 ? {} : { problems: [...node.problems].map((code) => ({ code })) }),
  };
}

export function publicEdge({ id, from, to, kind, roles }: GraphEdge): PublicEdge {
  return { id, from, to, kind, ...(roles.size === 0 ? {} : { roles: rolesInOrder(roles) }) };
}

const idsOf = (items: ReadonlyArray<{ id: string }>): string[] => items.map((item) => item.id);

/** The edges whose two ends are drawn. */
const between = (edges: Iterable<GraphEdge>, drawn: ReadonlySet<string>): GraphEdge[] =>
  [...edges].filter((edge) => drawn.has(edge.from) && drawn.has(edge.to));

/** The comparison, with every removed node and line: a part of them would look like the whole. */
function projectDiff({ state }: ProjectionInput): PublicDiff | null {
  if (state.diff.state === 'not-requested' || state.release === null) return null;
  const { added, removed, changed, addedEdges, removedEdges } = state.diff.value;
  return {
    schema: DIFF_SCHEMA,
    state: state.diff.state,
    base: state.diff.base,
    target: state.release.siteRelease,
    nodes: { added, removed: idsOf(removed), changed },
    edges: { added: addedEdges, removed: idsOf(removedEdges) },
    baseNodes: removed.map(publicNode),
    baseEdges: removedEdges.map(publicEdge),
  };
}

/** Limits that stop a graph's growth; any other stop left something unread. */
const isSizeStop = (stop: StopReason | null): boolean => stop === 'graph-size' || stop === 'output-size';

function graphCoverage(input: ProjectionInput, nodes: PublicNode[], edges: PublicEdge[]): Coverage['graph'] {
  const { state } = input;
  const complete = state.graph?.complete === true;
  const stop = complete ? null : (state.graph?.stoppedBy ?? state.stoppedBy ?? input.stoppedBy);
  const graphState = complete ? 'complete' : isSizeStop(stop) ? 'truncated' : 'incomplete';
  const problems = nodes.filter((node) => node.problems !== undefined).length;
  return { state: graphState, nodes: nodes.length, edges: edges.length, problems, stoppedBy: stop };
}

function presenceCoverage({ state, budget, stoppedBy }: ProjectionInput): Coverage['presence'] {
  const counts = presenceCounts(state.graph?.nodes.values() ?? [], budget.used('checks'));
  const { records } = counts;
  const open = state.graph === null || counts.unchecked + counts.inFlightAtAnswer + records.unchecked > 0;
  const failed = counts.failed + records.failed > 0;
  const none = counts.checkable > 0 && counts.unsupported === counts.checkable;
  const own = state.presence?.stoppedBy ?? stoppedBy ?? state.stoppedBy;
  const stop = open ? own : failed ? 'store-failed' : null;
  return { state: none ? 'unsupported' : open || failed ? 'partial' : 'complete', ...counts, stoppedBy: stop };
}

const PARTS: readonly RetentionPart[] = ['live', 'preview', 'operations'];

function retentionCoverage({ state, stoppedBy }: ProjectionInput): Coverage['retention'] {
  const { progress, done, queue } = state.retention;
  const { live, preview, operations, history, problems, stops } = progress;
  const whole = history.state === 'complete' && PARTS.every((part) => progress[part] === 'covered');
  const stop = progress.stoppedBy ?? (done ? null : (queue?.stoppedBy ?? stoppedBy ?? state.stoppedBy));
  /** A part the scan never came to was stopped by what stopped the scan; without a database there is no part. */
  const stopOfPart = (part: RetentionPart): StopReason | null => {
    if (part === 'operations' && progress.noDatabase) return null;
    return stops[part] ?? (progress[part] === 'unknown' ? stop : null);
  };
  return {
    state: whole ? 'complete' : 'partial',
    live,
    preview,
    operations,
    stoppedBy: { live: stopOfPart('live'), preview: stopOfPart('preview'), operations: stopOfPart('operations') },
    history: { ...history, stoppedBy: stop },
    problems: [...new Set(problems)],
  };
}

const REPORTED_LIMITS = [
  'records',
  'recordBytes',
  'recordMaxBytes',
  'checks',
  'nodes',
  'edges',
  'outputBytes',
  'timeMs',
  'concurrency',
] as const;

export function usedOf(budget: RequestBudget): BudgetReport['used'] {
  const { records, recordBytes, checks, nodes, edges, timeMs } = budget.use();
  return { records, recordBytes, checks, nodes, edges, timeMs };
}

function budgetReport(budget: RequestBudget): BudgetReport {
  const limits = Object.fromEntries(REPORTED_LIMITS.map((name) => [name, budget.limits[name]]));
  return { limits, used: usedOf(budget) };
}

/** The whole answer. Synchronous: nothing changes the state while it is made, and nothing later changes it. */
export function projectGraph(input: ProjectionInput): StorageGraph {
  const { site, channel, state, budget } = input;
  const drawn = state.graph === null ? (state.broken === null ? [] : [state.broken]) : state.graph.nodes.values();
  const nodes = [...drawn].map(publicNode);
  const edges = between(state.graph?.edges.values() ?? [], new Set(idsOf(nodes))).map(publicEdge);
  const diff = projectDiff(input);
  return {
    schema: GRAPH_SCHEMA,
    site,
    channel,
    release: state.release === null ? null : { ...state.release },
    history: { ...state.history },
    selectors: state.selectors,
    nodes,
    edges,
    omitted: [],
    ...(diff === null ? {} : { diff }),
    coverage: {
      graph: graphCoverage(input, nodes, edges),
      presence: presenceCoverage(input),
      retention: retentionCoverage(input),
      diff: { state: state.diff.state },
      release: state.membership,
    },
    budget: budgetReport(budget),
    observedAt: input.observedAt,
    cached: false,
  };
}
