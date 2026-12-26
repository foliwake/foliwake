// What the media catalog says today of the items a graph shows: title, path and current version. It is no part of a
// release, so it is never compared, kept or mixed with what the release bound: it stands in `item.now`, and
// `coverage.catalog` says whether it was read. Whoever answers a graph brings the question (`AskItems`), because who may
// read the catalog is core's to decide. An answer waits for it only within its own time, and never fails by it.
import type { InspectClock } from './clock.js';
import type { PublicNode, StorageGraph } from './graph-json.js';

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

/** Asks the catalog about items by their IDs. */
export type AskItems = (ids: readonly string[]) => Promise<ItemsNow>;

export interface AskingNow {
  ask: AskItems | undefined;
  clock: InspectClock;
  /** How long the answer may still wait, in milliseconds. */
  timeLeft: number;
}

const UNREAD: ItemsNow = Object.freeze({ state: 'unread', items: new Map() });

async function askWithin({ ask, clock, timeLeft }: AskingNow, ids: readonly string[]): Promise<ItemsNow> {
  if (ask === undefined || timeLeft <= 0) return UNREAD;
  let cancel = () => {};
  const late = new Promise<ItemsNow>((resolve) => (cancel = clock.after(timeLeft, () => resolve(UNREAD))));
  try {
    return await Promise.race([ask(ids), late]);
  } catch {
    return UNREAD;
  } finally {
    cancel();
  }
}

function withNow(node: PublicNode, items: ItemsNow['items']): PublicNode {
  const now = node.item === undefined ? undefined : items.get(node.item.id);
  return now === undefined ? node : { ...node, item: { ...node.item!, now } };
}

/** `answer` with what its items are now. One that shows no item is given back as it is, and nobody is asked. */
export async function withItemsNow(answer: StorageGraph, asking: AskingNow): Promise<StorageGraph> {
  const { nodes, diff, coverage } = answer;
  const shown = [...nodes, ...(diff?.baseNodes ?? [])].flatMap(({ item }) => (item === undefined ? [] : [item.id]));
  if (shown.length === 0) return answer;
  const { state, items } = await askWithin(asking, [...new Set(shown)]);
  const named = (all: PublicNode[]) => all.map((node) => withNow(node, items));
  return {
    ...answer,
    nodes: named(nodes),
    ...(diff === undefined ? {} : { diff: { ...diff, baseNodes: named(diff.baseNodes) } }),
    coverage: { ...coverage, catalog: { state } },
  };
}
