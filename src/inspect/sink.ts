// Where graph sources emit (storage graph inspector): nodes and edges one at a time, and retention targets one at a
// time. Every emission charges the request budget before anything is kept, and awaits the work meter (meter.ts), so
// the graph limits and the stops hold inside one large entry: an entry with 100,000 media keys stops at the node
// limit, or at the next checkpoint after a disconnect or the deadline.
import type { RequestBudget } from './budget.js';
import type { TargetRef } from './keys.js';
import type { WorkMeter } from './meter.js';

/** A node as a source describes it. The builder owns what the other fields mean. */
export interface SourceNode {
  id: string;
  [field: string]: unknown;
}

export interface SourceEdge {
  id: string;
  from: string;
  to: string;
  [field: string]: unknown;
}

/** What a source emits into. False: the build or the graph budget stopped, and the source returns. */
export interface GraphSink {
  node(node: SourceNode): Promise<boolean>;
  edge(edge: SourceEdge): Promise<boolean>;
  /** A unit of work that gives nothing to draw. */
  step(): Promise<boolean>;
}

/** What the retention scan emits into. False: the scan stopped. */
export interface TargetSink {
  target(ref: TargetRef): Promise<boolean>;
  /** The entry names something that cannot be read. */
  unreadable(): Promise<boolean>;
  step(): Promise<boolean>;
}

/** Merges a node or edge emitted again under a known ID into the kept one. */
export type Merge<T> = (kept: T, again: T) => void;

export interface BudgetSinkOptions {
  budget: RequestBudget;
  meter: WorkMeter;
  mergeNode?: Merge<SourceNode>;
  mergeEdge?: Merge<SourceEdge>;
}

/** A sink that keeps nodes and edges by ID, each new ID charged to the budget. */
export class BudgetSink implements GraphSink {
  readonly nodes = new Map<string, SourceNode>();
  readonly edges = new Map<string, SourceEdge>();
  readonly #options: BudgetSinkOptions;

  constructor(options: BudgetSinkOptions) {
    this.#options = options;
  }

  node(node: SourceNode): Promise<boolean> {
    return this.#keep(this.nodes, node, 'nodes', this.#options.mergeNode);
  }

  edge(edge: SourceEdge): Promise<boolean> {
    return this.#keep(this.edges, edge, 'edges', this.#options.mergeEdge);
  }

  step(): Promise<boolean> {
    return this.#options.meter.step();
  }

  async #keep<T extends { id: string }>(kept: Map<string, T>, item: T, counter: 'nodes' | 'edges', merge?: Merge<T>) {
    const { budget, meter } = this.#options;
    if (meter.stoppedBy !== null) return false;
    const known = kept.get(item.id);
    if (known !== undefined) merge?.(known, item);
    else if (budget.take(counter)) kept.set(item.id, item);
    else meter.stop(budget.stopOf(counter));
    return meter.step();
  }
}

/** A target sink that reports each emitted target whose key is in `keys`, and what could not be read. */
export class MatchingTargetSink implements TargetSink {
  constructor(
    private readonly keys: ReadonlySet<string>,
    private readonly meter: WorkMeter,
    private readonly matched: (ref: TargetRef) => void,
    private readonly onUnreadable: () => void = () => {},
  ) {}

  async target(ref: TargetRef): Promise<boolean> {
    if (this.keys.has(ref.key)) this.matched(ref);
    return this.meter.step();
  }

  unreadable(): Promise<boolean> {
    this.onUnreadable();
    return this.meter.step();
  }

  step(): Promise<boolean> {
    return this.meter.step();
  }
}
