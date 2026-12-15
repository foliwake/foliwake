// Shared helpers of the index-work tests: a reader whose reads finish when a test says so, a manual clock,
// and a way to let queued microtasks run. The module is internal to the origin package (no subpath), so the
// tests import its built file.
import '../isolate-ledger.js';

import {
  createManualClock,
  createPieceWork,
  createWorkGate,
  PIECE_CEILINGS,
} from '../../packages/origin/dist/eligibility-work.js';

/** Lets every queued promise job run, several rounds deep. */
export async function settle(rounds = 5) {
  for (let round = 0; round < rounds; round += 1) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * A reader the test drives. Every admitted read is recorded with its `declare`, its signal and two ways to
 * end it. A read whose signal aborts rejects at once, as a store read does when cancelled, unless
 * `ignoresAbort`: then it runs on until the test ends it.
 */
export function controlledReader({ ignoresAbort = false } = {}) {
  const reads = [];
  const read = (admitted) =>
    new Promise((resolve, reject) => {
      const entry = { ...admitted, resolve, reject, isSettled: false };
      const finish = (end) => (value) => {
        if (entry.isSettled) return;
        entry.isSettled = true;
        end(value);
      };
      entry.resolve = finish(resolve);
      entry.reject = finish(reject);
      const onAbort = () => entry.reject(new Error('aborted read'));
      if (!ignoresAbort) admitted.signal.addEventListener('abort', onAbort, { once: true });
      reads.push(entry);
    });
  return { read, reads, running: () => reads.filter((entry) => !entry.isSettled) };
}

/** One gate, a manual clock, and a handler on it with a controlled reader. */
export function handlerOn(gate, clock, options = {}) {
  const reader = controlledReader({ ignoresAbort: options.ignoresAbort });
  const share = gate.share(options.limits);
  const work = createPieceWork({ share, read: reader.read, clock, waitMs: options.waitMs ?? 2000 });
  return { share, work, reader };
}

/**
 * A manual clock whose timers can be delivered late: `lag` moves the time without firing any timer, as a
 * long synchronous parse does to a real event loop; `advance` then fires what fell due.
 */
export function laggingClock() {
  const base = createManualClock();
  let offset = 0;
  return {
    now: () => base.now() + offset,
    setTimer: (ms, fire) => base.setTimer(ms, fire),
    advance: (ms) => base.advance(ms),
    lag: (ms) => {
      offset += ms;
    },
    pendingTimers: () => base.pendingTimers(),
  };
}

export function setup(options = {}) {
  const clock = options.clock ?? createManualClock();
  const gate = createWorkGate(options.processLimits);
  return { clock, gate, ...handlerOn(gate, clock, options) };
}

/** A promise's state now, without waiting for it. */
export function track(promise) {
  const state = { isSettled: false, value: undefined, error: undefined };
  promise.then(
    (value) => Object.assign(state, { isSettled: true, value }),
    (error) => Object.assign(state, { isSettled: true, error }),
  );
  return state;
}

export const SHARD = PIECE_CEILINGS.shard;
export const ROOT = PIECE_CEILINGS.root;

/** A digest-shaped key; the module does not look inside keys. */
export const keyOf = (n) => `eligibility/sha256/${n.toString(16).padStart(64, '0')}`;
