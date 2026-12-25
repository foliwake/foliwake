// Expands the asked pages into the graph of what their records name: a worklist over the sources. Each node ID is
// expanded once, so a cycle ends; each new node and edge is charged to the request budget by the sink, and every
// emission passes the work meter, so a limit, the deadline or a client that left ends it inside one large page.
import type { RequestBudget } from './budget.js';
import { type GraphEdge, type GraphNode, mergeEdge, mergeNode } from './graph-model.js';
import { GRAPH_SOURCES, type GraphSource } from './graph-sources.js';
import { type WorkMeter, runSteps } from './meter.js';
import type { ReleaseContent } from './release-content.js';
import { BudgetSink } from './sink.js';
import type { StopReason } from './stop.js';

/** One release's graph. It fills while it is built, so an answer cut by the deadline shows what there was. */
export class ReleaseGraph {
  readonly #sink: BudgetSink;
  readonly #visited = new Set<string>();
  #expanded = false;
  #unreadable = false;

  constructor(
    readonly release: ReleaseContent,
    private readonly meter: WorkMeter,
    budget: RequestBudget,
    private readonly sources: readonly GraphSource[] = GRAPH_SOURCES,
  ) {
    this.#sink = new BudgetSink({ budget, meter, mergeNode, mergeEdge });
  }

  get nodes(): ReadonlyMap<string, GraphNode> {
    return this.#sink.nodes as Map<string, GraphNode>;
  }

  get edges(): ReadonlyMap<string, GraphEdge> {
    return this.#sink.edges as Map<string, GraphEdge>;
  }

  /** Whether the graph is all the records name: every node was expanded, and nothing in them was unreadable. */
  get complete(): boolean {
    return this.#expanded && !this.#unreadable;
  }

  get stoppedBy(): StopReason | null {
    return this.meter.stoppedBy;
  }

  /** Runs work over this release's records under the graph's meter. Null: stopped. */
  work<T>(steps: Generator<void, T>): Promise<T | null> {
    return runSteps(this.meter, steps);
  }

  /** Something asked for cannot be read in this release, and no node says so. */
  markUnreadable(): void {
    this.#unreadable = true;
  }

  /** Draws `seeds` and what they lead to. It may be called again with more seeds. */
  async expand(seeds: readonly GraphNode[]): Promise<void> {
    this.#expanded = false;
    for (const seed of seeds) if (!(await this.#sink.node(seed))) return;
    // The map is walked while it grows: nodes the sources add are visited in their turn, once each.
    for (const node of this.nodes.values()) {
      if (this.#visited.has(node.id)) continue;
      this.#visited.add(node.id);
      if (!(await this.#visit(node))) return;
    }
    this.#expanded = true;
    this.#unreadable ||= [...this.nodes.values()].some((node) => node.problems.has('RECORD_INVALID'));
  }

  async #visit(node: GraphNode): Promise<boolean> {
    for (const source of this.sources) {
      if (node.entry !== null && source.expands.includes(node.kind)) {
        await source.expand(node, this.release, this.#sink);
      }
      if (this.meter.stoppedBy !== null) return false;
    }
    return true;
  }
}
