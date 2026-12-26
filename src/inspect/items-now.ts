// What the media catalog says today of the items a graph shows: title, path and current version. It is no part of a
// release, so it is never compared, kept or mixed with what the release bound: it stands in `item.now`, and
// `coverage.catalog` says whether it was read.
//
// Asking is the last phase of an inspection, also when a kept answer is given: it runs inside the site's slot, with a
// share of the time left, and reads through the boundary, so nothing is read once the time is up or the client is
// gone, and the slot waits for a call that is still in flight. Whoever asks for the graph brings the question
// (`AskItems`), because who may read the catalog is core's to decide.
import type { Store } from '../store/types.js';
import type { Inspection } from './boundary.js';
import type { RequestBudget } from './budget.js';
import type { PublicNode, StorageGraph } from './graph-json.js';
import { type Lanes, withinPhase } from './lanes.js';

export interface ItemNow {
  title: string;
  path: string;
  /** The number of its current version. */
  version: number;
}

/** `unread`: the catalog did not answer, or not in time; `not-allowed`: the caller may not read it. */
export type ItemsNowState = 'read' | 'unread' | 'not-allowed';

export interface ItemsNow {
  state: ItemsNowState;
  /** Item ID → what it is now; without an item the catalog does not have, or not for this caller. */
  items: ReadonlyMap<string, ItemNow>;
}

/** How the catalog may be read for an inspection: `withinMs` from the moment of the question. */
export interface CatalogReading {
  reads: Pick<Store, 'get'>;
  withinMs: number;
}

/** Asks the catalog about items by their IDs. */
export type AskItems = (ids: readonly string[], reading: CatalogReading) => Promise<ItemsNow>;

export const UNREAD: ItemsNow = Object.freeze({ state: 'unread', items: new Map() });

export interface AskingNow {
  ask: AskItems | undefined;
  inspection: Inspection;
  lanes: Lanes;
  budget: RequestBudget;
}

/** What the catalog says of `ids` now; `unread` when it does not say so within its share of the time. */
export async function askItemsNow(ids: readonly string[], asking: AskingNow): Promise<ItemsNow> {
  const { ask, inspection, lanes, budget } = asking;
  if (ask === undefined || ids.length === 0 || lanes.checkDeadline() !== null) return UNREAD;
  const withinMs = budget.limits.catalogShare * budget.timeLeft();
  const deadline = budget.clock.now() + withinMs;
  const queue = lanes.queue('catalog', { deadline });
  const reading = { reads: inspection.forPhase(queue).catalogReads(), withinMs };
  try {
    const said = await withinPhase(queue, ask(ids, reading));
    // By the clock, not by the timer: work that held the process may have run past the deadline unnoticed.
    return budget.clock.now() < deadline ? said : UNREAD;
  } catch {
    return UNREAD;
  } finally {
    queue.close();
  }
}

const shownNodes = ({ nodes, diff }: StorageGraph): PublicNode[] => [...nodes, ...(diff?.baseNodes ?? [])];

/** The items an answer shows, each once. */
export const itemIdsOf = (answer: StorageGraph): string[] => [
  ...new Set(shownNodes(answer).flatMap(({ item }) => (item === undefined ? [] : [item.id]))),
];

function withNow(node: PublicNode, items: ItemsNow['items']): PublicNode {
  const now = node.item === undefined ? undefined : items.get(node.item.id);
  return now === undefined ? node : { ...node, item: { ...node.item!, now } };
}

/** `answer` with what its items are now; one that shows no item is given back as it is. */
export function withItemsNow(answer: StorageGraph, { state, items }: ItemsNow): StorageGraph {
  if (itemIdsOf(answer).length === 0) return answer;
  const { nodes, diff, coverage } = answer;
  const named = (all: PublicNode[]) => all.map((node) => withNow(node, items));
  return {
    ...answer,
    nodes: named(nodes),
    ...(diff === undefined ? {} : { diff: { ...diff, baseNodes: named(diff.baseNodes) } }),
    coverage: { ...coverage, catalog: { state } },
  };
}
