// Runs work on items with two bounds: how many at once, and how many bytes in flight. An item larger than
// the whole byte budget still runs, alone. A stop request or the first failure ends the taking of new items;
// work already started is let finish, then the failure (if any) is thrown.

export interface PoolBounds<T> {
  concurrency: number;
  budgetBytes: number;
  sizeOf(item: T): number;
  /** Asked before each new item: true stops taking items. */
  shouldStop?(): boolean;
}

export interface PoolOutcome {
  started: number;
  stopped: boolean;
}

interface Flight {
  running: Set<Promise<void>>;
  bytes: number;
  failure: { error: unknown } | null;
}

/** Runs `work` on each item in order within the bounds. */
export async function runBounded<T>(
  items: Iterable<T>,
  bounds: PoolBounds<T>,
  work: (item: T) => Promise<void>,
): Promise<PoolOutcome> {
  const flight: Flight = { running: new Set(), bytes: 0, failure: null };
  let started = 0;
  let stopped = false;
  for (const item of items) {
    const cost = Math.min(Math.max(bounds.sizeOf(item), 0), bounds.budgetBytes);
    await waitForRoom(flight, bounds, cost);
    if (flight.failure) break;
    if (bounds.shouldStop?.()) {
      stopped = true;
      break;
    }
    launch(flight, cost, () => work(item));
    started += 1;
  }
  await Promise.all(flight.running);
  if (flight.failure) throw flight.failure.error;
  return { started, stopped };
}

async function waitForRoom<T>(flight: Flight, bounds: PoolBounds<T>, cost: number): Promise<void> {
  const full = (): boolean =>
    flight.running.size >= bounds.concurrency || (flight.running.size > 0 && flight.bytes + cost > bounds.budgetBytes);
  while (full() && !flight.failure) await Promise.race(flight.running);
}

function launch(flight: Flight, cost: number, run: () => Promise<void>): void {
  flight.bytes += cost;
  const settled = run()
    .catch((error: unknown) => {
      flight.failure ??= { error };
    })
    .finally(() => {
      flight.bytes -= cost;
      flight.running.delete(settled);
    });
  flight.running.add(settled);
}
