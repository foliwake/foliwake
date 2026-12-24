// The answer of an inspection, from the state of its build at the moment of the answer: the public JSON, measured
// while it is made so it never passes the output limit, and the coverage of each section. What was not done is said
// so; nothing unread becomes "missing", "removed" or "not referenced".
import type { RequestBudget } from './budget.js';
import type { GraphDiff } from './graph-diff.js';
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

function objectFields(node: GraphNode): Partial<PublicNode> {
  if (node.target === null) return {};
  const referencedBy = { reasons: node.reasons, reasonCount: node.reasonCount };
  return { key: node.target.key, size: node.size, referencedBy };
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
    ...(node.names.size === 0 ? {} : { names: [...node.names] }),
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

/** Items projected while the output limit admits them. */
class Output {
  full = false;

  constructor(private readonly budget: RequestBudget) {}

  take<T, P>(items: Iterable<T>, project: (item: T) => P): P[] {
    const taken: P[] = [];
    for (const item of items) {
      if (this.full) break;
      const projected = project(item);
      this.full = !this.budget.admit('outputBytes', Buffer.byteLength(JSON.stringify(projected)) + 1);
      if (!this.full) taken.push(projected);
    }
    return taken;
  }
}

function* capped<T>(items: Iterable<T>, limit: number): Iterable<T> {
  let left = limit;
  for (const item of items) {
    if (left <= 0) return;
    left -= 1;
    yield item;
  }
}

const idsOf = (items: ReadonlyArray<{ id: string }>): string[] => items.map((item) => item.id);

function projectDiff(input: ProjectionInput, output: Output): PublicDiff | null {
  const { state, budget } = input;
  if (state.diff.state === 'not-requested' || state.release === null) return null;
  const value: GraphDiff = state.diff.value;
  const { baseNodes: nodeLimit } = budget.limits;
  const baseNodes = output.take(capped(value.removed, nodeLimit), publicNode);
  const drawn = new Set([...idsOf(baseNodes), ...(state.graph?.nodes.keys() ?? [])]);
  const edges = value.removedEdges.filter((edge) => drawn.has(edge.from) && drawn.has(edge.to));
  return {
    schema: DIFF_SCHEMA,
    state: state.diff.state,
    base: state.diff.base,
    target: state.release.siteRelease,
    nodes: { added: value.added, removed: idsOf(value.removed), changed: value.changed },
    edges: { added: value.addedEdges, removed: idsOf(value.removedEdges) },
    baseNodes,
    baseEdges: output.take(capped(edges, nodeLimit * 2), publicEdge),
  };
}

/** Limits that stop a graph's growth; any other stop left something unread. */
const SIZE_STOPS: ReadonlySet<StopReason> = new Set(['graph-size', 'output-size']);

function graphCoverage(input: ProjectionInput, nodes: PublicNode[], edges: PublicEdge[], cut: boolean) {
  const { state, stoppedBy } = input;
  const complete = state.graph?.complete === true && !cut;
  const own = cut ? 'output-size' : (state.graph?.stoppedBy ?? state.stoppedBy);
  const stop: StopReason | null = complete ? null : (own ?? stoppedBy);
  const graphState = complete ? 'complete' : stop !== null && SIZE_STOPS.has(stop) ? 'truncated' : 'incomplete';
  const problems = nodes.filter((node) => node.problems !== undefined).length;
  return { state: graphState, nodes: nodes.length, edges: edges.length, problems, stoppedBy: stop } as const;
}

function presenceCoverage({ state, budget, stoppedBy }: ProjectionInput): Coverage['presence'] {
  const counts = presenceCounts(state.graph?.nodes.values() ?? [], budget.used('checks'));
  const open = state.graph === null || counts.unchecked + counts.inFlightAtAnswer > 0;
  const none = counts.checkable > 0 && counts.unsupported === counts.checkable;
  const own = state.presence?.stoppedBy ?? stoppedBy ?? state.stoppedBy;
  return { state: none ? 'unsupported' : open ? 'partial' : 'complete', ...counts, stoppedBy: open ? own : null };
}

function retentionCoverage({ state, stoppedBy }: ProjectionInput): Coverage['retention'] {
  const { progress, done, queue } = state.retention;
  const { live, preview, operations, history, problems } = progress;
  const whole = history.state === 'complete' && [live, preview, operations].every((part) => part === 'covered');
  const stop = progress.stoppedBy ?? (done ? null : (queue?.stoppedBy ?? stoppedBy ?? state.stoppedBy));
  return {
    state: whole ? 'complete' : 'partial',
    live,
    preview,
    operations,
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

/** The public answer. Synchronous: nothing changes the state while it is made, and nothing later changes it. */
export function projectGraph(input: ProjectionInput): StorageGraph {
  const { site, channel, state, budget } = input;
  const output = new Output(budget);
  const drawn = state.graph === null ? (state.broken === null ? [] : [state.broken]) : state.graph.nodes.values();
  const nodes = output.take(drawn, publicNode);
  const kept = new Set(idsOf(nodes));
  const between = [...(state.graph?.edges.values() ?? [])].filter((edge) => kept.has(edge.from) && kept.has(edge.to));
  const edges = output.take(between, publicEdge);
  const cut = output.full;
  const diff = projectDiff(input, output);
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
      graph: graphCoverage(input, nodes, edges, cut),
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
