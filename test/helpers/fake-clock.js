// A fake clock for the inspector's deadlines (src/inspect/clock.ts) and for store calls that take time. Time moves
// only in advance(). Timers due at the same instant run in the order they were set, and all work that follows one
// settles before the next runs: a deadline set at admission fires, and is answered, before a store call that settles
// at that instant (the deadline wins). jump() moves time without running timers. A real-time watchdog,
// independent of this clock, fails a test that hangs.
import { setImmediate as tick } from 'node:timers/promises';

export function createFakeClock() {
  let now = 0;
  let timers = [];
  let sequence = 0;
  const clock = {
    now: () => now,
    after(ms, run) {
      const timer = { at: now + Math.max(0, ms), run, sequence: (sequence += 1) };
      timers.push(timer);
      return () => {
        timers = timers.filter((t) => t !== timer);
      };
    },
  };
  /** Runs the timers due by `now + ms` one at a time, in time order (equal times: in the order they were set). */
  async function advance(ms) {
    const end = now + ms;
    for (;;) {
      await settle();
      const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at || a.sequence - b.sequence);
      if (due.length === 0) break;
      const timer = due[0];
      now = timer.at;
      timers = timers.filter((t) => t !== timer);
      timer.run();
    }
    now = end;
    await settle();
  }
  /** Moves the clock without running any timer: as when the event loop is busy and a deadline timer is late. */
  function jump(ms) {
    now += ms;
  }
  return { clock, advance, jump, pending: () => timers.length };
}

/** Lets promise chains and immediates run. */
export async function settle(rounds = 20) {
  for (let i = 0; i < rounds; i += 1) await tick();
}

/** A promise settled from outside. */
export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Fails the test after `ms` of real time; cancel() in finally. */
export function watchdog(ms, what = 'test') {
  let timer;
  const fired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} ran longer than ${ms} ms`)), ms);
  });
  fired.catch(() => {});
  return { fired, cancel: () => clearTimeout(timer) };
}
