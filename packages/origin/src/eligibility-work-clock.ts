// The clock of the bounded wait. Injected, so tests and the benchmark decide when a wait ends.

/** Cancels a timer. Calling it after the timer fired, or twice, does nothing. */
export type CancelTimer = () => void;

export interface WorkClock {
  now(): number;
  /** Calls `fire` once, `ms` milliseconds from now, unless cancelled first. */
  setTimer(ms: number, fire: () => void): CancelTimer;
}

/** The process clock. Its timers do not keep a Node process alive. */
export const SYSTEM_CLOCK: WorkClock = {
  now: () => Date.now(),
  setTimer(ms, fire) {
    const timer = setTimeout(fire, ms);
    (timer as { unref?: () => void }).unref?.();
    return () => clearTimeout(timer);
  },
};

/** A clock that moves only when told to: `advance` fires every timer that falls due, in order. */
export interface ManualClock extends WorkClock {
  advance(ms: number): void;
  /** Timers set and not yet fired or cancelled. */
  pendingTimers(): number;
}

interface ManualTimer {
  due: number;
  order: number;
  fire: () => void;
}

function nextDue(timers: Set<ManualTimer>, until: number): ManualTimer | null {
  let next: ManualTimer | null = null;
  for (const timer of timers) {
    if (timer.due > until) continue;
    const isEarlier = !next || timer.due < next.due || (timer.due === next.due && timer.order < next.order);
    if (isEarlier) next = timer;
  }
  return next;
}

export function createManualClock(start = 0): ManualClock {
  const timers = new Set<ManualTimer>();
  let now = start;
  let order = 0;
  return {
    now: () => now,
    setTimer(ms, fire) {
      const timer = { due: now + Math.max(ms, 0), order: order++, fire };
      timers.add(timer);
      return () => timers.delete(timer);
    },
    advance(ms) {
      const until = now + ms;
      for (let timer = nextDue(timers, until); timer; timer = nextDue(timers, until)) {
        timers.delete(timer);
        now = timer.due;
        timer.fire();
      }
      now = until;
    },
    pendingTimers: () => timers.size,
  };
}
