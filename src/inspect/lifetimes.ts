// The two lifetimes of an inspection, and its slots.
//
// 1. The response races the build against the build stop (the deadline, the client gone). When the race ends it
//    seals the build's state and takes an immutable snapshot of the work done: results that settled before it are
//    in the answer; lanes still held are what was in flight.
// 2. The settlement: the build keeps its site slot and its process slot until every lane has drained. Results that
//    settle later land in sealed state and change nothing: never a sent answer, never the cache.
//
// A store that hangs for good keeps its site's slot until the process restarts. That is on purpose and visible:
// INSPECT_BUSY says the slot is draining, with how many lanes are held and since when, and a counter and a log line
// record it.
import { log } from '../observability/logging.js';
import { count } from '../observability/timings.js';
import type { InspectClock } from './clock.js';
import type { Lanes } from './lanes.js';
import { InspectError, type StopReason } from './stop.js';

/**
 * The one rule for state a build writes: it is writable until the answer seals it, and only through write(). Once
 * sealed, nothing a late result carries reaches it. State that outlives the request (a cache, anything shared
 * between requests) may be published only through it; in this slice no part of a build keeps any, and the history
 * walk is request-scoped. After sealing, the lanes are closed too, so a late step cannot start a store call.
 */
export class Latch {
  #sealed = false;

  get sealed(): boolean {
    return this.#sealed;
  }

  seal(): void {
    this.#sealed = true;
  }

  /** Runs `write` only while the state is not sealed: a late result is dropped. */
  write(write: () => void): boolean {
    if (this.#sealed) return false;
    write();
    return true;
  }
}

interface SlotHolder {
  lanes: Lanes | null;
  drainingSince: number | null;
}

/** One build's hold on its site and on the process. */
export class Slot {
  #released = false;

  constructor(
    private readonly slots: InspectSlots,
    readonly site: string,
    private readonly holder: SlotHolder,
  ) {}

  /** The lanes whose drain releases this slot. */
  attach(lanes: Lanes): void {
    this.holder.lanes = lanes;
  }

  /** The answer was sent; the slot is held until the lanes drain. */
  answered(now: number): void {
    const outstanding = this.holder.lanes?.outstanding ?? 0;
    if (outstanding === 0) return;
    this.holder.drainingSince = now;
    count('inspect.build.draining');
    log('inspect').warn('storage inspection answered with {outstanding} store calls still running', { outstanding });
  }

  release(): void {
    if (this.#released) return;
    this.#released = true;
    this.slots.free(this.site);
  }
}

/** One build per site and at most `perProcess` per process. Busy answers at once: requests are never queued. */
export class InspectSlots {
  readonly #held = new Map<string, SlotHolder>();

  constructor(private readonly perProcess = 2) {}

  get held(): number {
    return this.#held.size;
  }

  acquire(site: string): Slot {
    const busy = this.#held.get(site);
    if (busy) throw busyError(busy);
    if (this.#held.size >= this.perProcess) throw new InspectError('INSPECT_BUSY', 'Other inspections are running.');
    const holder: SlotHolder = { lanes: null, drainingSince: null };
    this.#held.set(site, holder);
    return new Slot(this, site, holder);
  }

  /** @internal */
  free(site: string): void {
    this.#held.delete(site);
  }
}

function busyError(holder: SlotHolder): InspectError {
  const draining = holder.drainingSince !== null;
  const details = { draining, outstanding: holder.lanes?.outstanding ?? 0, since: holder.drainingSince };
  const message = draining
    ? 'The previous inspection of this site is still waiting for its store calls to finish.'
    : 'This site is being inspected already.';
  return new InspectError('INSPECT_BUSY', message, details);
}

export interface Answering<T> {
  /** The build: it writes its state through `latch`. */
  build: Promise<void>;
  lanes: Lanes;
  latch: Latch;
  slot: Slot;
  clock: InspectClock;
  /** The answer, from the state as it is when the race ends. */
  snapshot(stoppedBy: StopReason | null): T;
}

type RaceEnd = { kind: 'built' } | { kind: 'failed'; error: unknown } | { kind: 'stopped'; reason: StopReason };

/**
 * Answers when the build ends or the build stops, whichever is first, then holds the slot until the lanes drain.
 * A build that ends or fails after its deadline by the clock (its timer had not run yet) is answered as stopped by
 * `time`. A build that fails before its deadline and before the stop fails the answer. The slot is released once
 * the lanes drained, also then.
 */
export async function answerWithin<T>({ build, lanes, latch, slot, clock, snapshot }: Answering<T>): Promise<T> {
  slot.attach(lanes);
  const end = await Promise.race<RaceEnd>([
    build.then(
      () => ({ kind: 'built' }),
      (error: unknown) => ({ kind: 'failed', error }),
    ),
    lanes.stopped().then((reason) => ({ kind: 'stopped', reason })),
  ]);
  const late = end.kind === 'stopped' ? null : lanes.checkDeadline();
  latch.seal();
  lanes.close();
  void lanes.drained().then(() => slot.release());
  build.catch(() => {}); // a build that fails after the answer changes nothing
  if (end.kind === 'failed' && late === null) throw end.error;
  const answer = snapshot(end.kind === 'stopped' ? end.reason : late);
  slot.answered(clock.now());
  return answer;
}
