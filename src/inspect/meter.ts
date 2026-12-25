// The awaitable checkpoint of every producer of an inspection: graph sources, sinks and retention scanners. A
// producer awaits step() for each unit of work. Every `every` units it yields to the event loop, so a disconnect
// event or a deadline timer runs inside one large entry, and then the stop is seen: step() answers false and the
// producer returns. Between yields, a stop that is already known is seen at once.
import { setImmediate as yieldToLoop } from 'node:timers/promises';

import type { RequestBudget } from './budget.js';
import type { Lanes, PhaseQueue } from './lanes.js';
import type { StopReason } from './stop.js';

/** Whether the work must stop now, and why. */
export type StopCheck = () => StopReason | null;

export interface WorkMeterOptions {
  /** Units between two yields. */
  every: number;
  check: StopCheck;
}

export class WorkMeter {
  readonly #every: number;
  readonly #check: StopCheck;
  #units = 0;
  #stoppedBy: StopReason | null = null;

  constructor({ every, check }: WorkMeterOptions) {
    this.#every = Math.max(1, Math.floor(every));
    this.#check = check;
  }

  get stoppedBy(): StopReason | null {
    return this.#stoppedBy;
  }

  /** Units counted so far. */
  get units(): number {
    return this.#units;
  }

  /** Stops the meter from outside (a budget the caller refused). */
  stop(reason: StopReason): void {
    this.#stoppedBy ??= reason;
  }

  /** Counts one unit; yields every `every` units. False: stopped, and the producer returns. */
  async step(): Promise<boolean> {
    if (this.#stopped()) return false;
    this.#units += 1;
    if (this.#units % this.#every === 0) await yieldToLoop();
    return !this.#stopped();
  }

  #stopped(): boolean {
    this.#stoppedBy ??= this.#check();
    return this.#stoppedBy !== null;
  }
}

/**
 * Runs work over record data: `steps` yields after each unit, and the meter is awaited for each. Every loop over what
 * a record holds is such a generator, or awaits the meter itself. Null: stopped before the end.
 */
export async function runSteps<T>(meter: Pick<WorkMeter, 'step'>, steps: Generator<void, T>): Promise<T | null> {
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
    if (!(await meter.step())) return null;
  }
}

/** The stop check of a build: the build stop, the phase stop, then the deadline of the budget. */
export function buildCheck(lanes: Lanes, budget: RequestBudget, queue?: PhaseQueue): StopCheck {
  return () => lanes.stoppedBy ?? queue?.stoppedBy ?? (budget.expired() ? 'time' : null);
}

/**
 * `items`, one at a time, while the meter allows. The meter is asked before each next item is pulled, so a stopped
 * scanner never makes its source read on: neither the next entry nor the next channel's records. A scanner reads
 * channels and their entries through this.
 */
export async function* metered<T>(items: AsyncIterable<T>, meter: WorkMeter): AsyncIterable<T> {
  const iterator = items[Symbol.asyncIterator]();
  try {
    while (await meter.step()) {
      const next = await iterator.next();
      if (next.done) return;
      yield next.value;
    }
  } finally {
    await iterator.return?.();
  }
}
