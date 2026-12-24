// Expands the asked pages into the graph of what their records name: a worklist over the sources. Each node ID is
// expanded once, so a cycle ends; each new node and edge is charged to the request budget by the sink, and every
// emission passes the work meter, so a limit, the deadline or a client that left ends it inside one large page.
import type { RequestBudget } from './budget.js';
import { type GraphEdge, type GraphNode, mergeEdge, mergeNode } from './graph-model.js';
import { GRAPH_SOURCES, type GraphSource } from './graph-sources.js';
import type { WorkMeter } from './meter.js';
import type { ReleaseContent } from './release-content.js';
import { BudgetSink } from './sink.js';
import type { StopReason } from './stop.js';

/** One release's graph. It fills while it is built, so an answer cut by the deadline shows what there was. */
export class ReleaseGraph {
  readonly #sink: BudgetSink;
  #complete = false;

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

  /** Whether every node was expanded: only then is the graph all the records name. */
  get complete(): boolean {
    return this.#complete;
  }

  get stoppedBy(): StopReason | null {
    return this.meter.stoppedBy;
  }

  async expand(seeds: readonly GraphNode[]): Promise<void> {
    for (const seed of seeds) if (!(await this.#sink.node(seed))) return;
    // The map is walked while it grows: nodes the sources add are visited in their turn, once each.
    for (const node of this.nodes.values()) {
      for (const source of this.sources) {
        if (node.entry !== null && source.expands.includes(node.kind))
          await source.expand(node, this.release, this.#sink);
        if (this.meter.stoppedBy !== null) return;
      }
    }
    this.#complete = true;
  }
}
