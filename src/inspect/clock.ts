// The time of an inspection: a monotonic clock and one-shot timers. Injected, so tests run deadlines on a fake clock.

export interface InspectClock {
  /** Milliseconds on a monotonic clock. */
  now(): number;
  /** Runs `run` once after `ms`; the returned function cancels it. */
  after(ms: number, run: () => void): () => void;
}

/** The process clock: performance.now() and timers that do not keep the process alive. */
export const systemClock: InspectClock = {
  now: () => performance.now(),
  after(ms, run) {
    const timer = setTimeout(run, Math.max(0, ms));
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};
