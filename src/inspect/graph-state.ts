// Everything one build has learnt, written through its latch and read once, when the answer is made.
import type { ReleaseGraph } from './graph-build.js';
import { type GraphDiff, noChange } from './graph-diff.js';
import type { DiffState, Membership, PublicRelease } from './graph-json.js';
import type { GraphNode } from './graph-model.js';
import type { PhaseQueue } from './lanes.js';
import { type RetentionProgress, newProgress } from './retention-scan.js';
import { type PageSelector, type ResolvedSelector, unknownSelectors } from './selectors.js';
import type { StopReason } from './stop.js';

export interface BuildState {
  release: PublicRelease | null;
  membership: Membership;
  history: { parent: string | null; child: string | null };
  selectors: ResolvedSelector[];
  graph: ReleaseGraph | null;
  /** The record that could not be read, when there is no graph. */
  broken: GraphNode | null;
  /** Why the build could not go on to a graph. */
  stoppedBy: StopReason | null;
  diff: { state: DiffState; base: string | null; value: GraphDiff };
  /** The queue of each phase once it began: it knows why the phase stopped. */
  presence: PhaseQueue | null;
  retention: { queue: PhaseQueue | null; done: boolean; progress: RetentionProgress };
}

/** The IDs of the catalog items the graph and its comparison show, each once. */
export function drawnItems({ graph, diff }: BuildState): string[] {
  const nodes = [...(graph?.nodes.values() ?? []), ...diff.value.removed];
  return [...new Set(nodes.flatMap(({ item }) => (item === null ? [] : [item.id])))];
}

export const newState = (diff: boolean, asked: readonly PageSelector[]): BuildState => ({
  release: null,
  membership: 'unverified',
  history: { parent: null, child: null },
  selectors: unknownSelectors(asked),
  graph: null,
  broken: null,
  stoppedBy: null,
  diff: { state: diff ? 'incomplete' : 'not-requested', base: null, value: noChange() },
  presence: null,
  retention: { queue: null, done: false, progress: newProgress() },
});
