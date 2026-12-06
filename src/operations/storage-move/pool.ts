// Runs work on items with two bounds: how many at once, and how many bytes held. Each item reserves its
// expected size before it starts; an item that finds it needs more (an object larger than listed) asks for it
// with `lease.ensure(bytes)`, which gives the reservation back and runs the item again once the larger share
// fits. An item larger than the whole budget still runs, alone. A stop request or the first failure ends the
// taking of new items; work already started is let finish, then the failure (if any) is thrown.

export interface PoolBounds<T> {
  concurrency: number;
  budgetBytes: number;
  /** The bytes an item is expected to hold. */
  sizeOf(item: T): number;
  /** Asked before each new item: true stops taking items. */
  shouldStop?(): boolean;
}

/** An item's share of the byte budget. */
export interface Lease {
  readonly reserved: number;
  /** Throws NeedsBytes when the item would hold more than it reserved: the pool runs it again with more. */
  ensure(bytes: number): void;
}

/** Thrown by `Lease.ensure`: the item holds nothing more until it has `bytes` reserved. */
export class NeedsBytes extends Error {
  readonly bytes: number;

  constructor(bytes: number) {
    super(`needs ${bytes} bytes reserved`);
    this.name = 'NeedsBytes';
    this.bytes = bytes;
  }
}

export interface PoolOutcome {
  started: number;
  stopped: boolean;
  /** The most bytes reserved at one time. */
  peakBytes: number;
}

/** Times an item may ask for a larger share before its run fails. */
const MAX_REGROWS = 3;

interface Budget {
  concurrency: number;
  limit: number;
  holders: number;
  bytes: number;
  peak: number;
  waiters: Array<() => void>;
}

function budgetOf<T>(bounds: PoolBounds<T>): Budget {
  return { concurrency: bounds.concurrency, limit: bounds.budgetBytes, holders: 0, bytes: 0, peak: 0, waiters: [] };
}

const fits = (budget: Budget, bytes: number): boolean =>
  budget.holders === 0 || (budget.holders < budget.concurrency && budget.bytes + bytes <= budget.limit);

async function acquire(budget: Budget, bytes: number): Promise<void> {
  while (!fits(budget, bytes)) await new Promise<void>((resolve) => budget.waiters.push(resolve));
  budget.holders += 1;
  budget.bytes += bytes;
  budget.peak = Math.max(budget.peak, budget.bytes);
}

function release(budget: Budget, bytes: number): void {
  budget.holders -= 1;
  budget.bytes -= bytes;
  for (const wake of budget.waiters.splice(0)) wake();
}

function leaseOf(reserved: number): Lease {
  return {
    reserved,
    ensure(bytes) {
      if (bytes > reserved) throw new NeedsBytes(bytes);
    },
  };
}

/**
 * Runs one item holding `reserved` bytes (already acquired); a larger need gives them back and waits. Whether
 * the item holds a share is tracked apart from its size: a share of 0 bytes still holds a slot.
 */
async function runHolding<T>(budget: Budget, item: T, reserved: number, work: Work<T>): Promise<void> {
  const share = { bytes: reserved, holding: true };
  try {
    for (let regrows = 0; ; regrows += 1) {
      try {
        return await work(item, leaseOf(share.bytes));
      } catch (error) {
        if (!(error instanceof NeedsBytes) || regrows >= MAX_REGROWS) throw error;
        await regrow(budget, share, error.bytes);
      }
    }
  } finally {
    if (share.holding) release(budget, share.bytes);
  }
}

async function regrow(budget: Budget, share: { bytes: number; holding: boolean }, bytes: number): Promise<void> {
  release(budget, share.bytes);
  share.holding = false;
  await acquire(budget, bytes);
  share.bytes = bytes;
  share.holding = true;
}

type Work<T> = (item: T, lease: Lease) => Promise<void>;

/** Runs `work` on each item in order within the bounds. */
export async function runBounded<T>(items: Iterable<T>, bounds: PoolBounds<T>, work: Work<T>): Promise<PoolOutcome> {
  const budget = budgetOf(bounds);
  const running = new Set<Promise<void>>();
  const failure: { error?: unknown; failed: boolean } = { failed: false };
  let started = 0;
  let stopped = false;
  for (const item of items) {
    const reserved = Math.max(bounds.sizeOf(item), 0);
    await acquire(budget, reserved);
    if (failure.failed || bounds.shouldStop?.()) {
      release(budget, reserved);
      stopped = !failure.failed;
      break;
    }
    const settled = runHolding(budget, item, reserved, work)
      .catch((error: unknown) => recordFailure(failure, error))
      .finally(() => running.delete(settled));
    running.add(settled);
    started += 1;
  }
  await Promise.all(running);
  if (failure.failed) throw failure.error;
  return { started, stopped, peakBytes: budget.peak };
}

function recordFailure(failure: { error?: unknown; failed: boolean }, error: unknown): void {
  if (failure.failed) return;
  failure.failed = true;
  failure.error = error;
}
