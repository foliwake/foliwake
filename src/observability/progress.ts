// Progress of a long operation while it runs: which step, "N of M", store
// requests so far, what it waits for. One source feeds two places:
//
// - the operation's row (`stage` and `steps`, what `operation list/get` show):
//   step changes at once, "N of M" at most every 500 ms (like a sync's stage);
// - the process's log (category ['foliwake', 'progress'], stderr only, see
//   ./logging.ts): a human line on a terminal, one JSON event per line with
//   --json or in a pipe; "N of M" at most every 5 s, a heartbeat after 30 s
//   without a line, and the wait for a lock.
//
// A tracker exists only inside ProgressTracker.run(); progressStep(), progress() and
// progressWaiting() find it through the async flow and do nothing without one
// (they cost a lookup). What they record is fixed text, step names and numbers:
// never a URL, key, path or content.
import { AsyncLocalStorage } from 'node:async_hooks';

import { log } from './logging.js';
import { counterReader } from './timings.js';

export interface ProgressEvent {
  /** The step's name: one of the tracked steps (an event for another step is not shown). */
  step: string;
  done: number;
  total: number | null;
  /** What is counted ("pages"); default "items". */
  unit?: string;
}

export type StepState = 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped';

export interface StepProgress {
  name: string;
  state: StepState;
}

/** Where an operation keeps its progress: its row's `stage` and `steps`. */
export interface ProgressRow {
  stage(text: string): void;
  steps(steps: StepProgress[]): void;
}

/** Time for a tracker; tests pass their own. */
export interface ProgressClock {
  now(): number;
  /** Calls `fn` every `ms` until the returned function is called. */
  every(ms: number, fn: () => void): () => void;
}

export interface ProgressOptions {
  /** What runs, as the lines name it (fixed text, such as "code deploy"). */
  name: string;
  /** The steps in the order they may run; each starts `pending`. */
  steps: readonly string[];
  row: ProgressRow;
  /** At most one "N of M" stage per this many ms in the row (default 500). */
  rowEveryMs?: number;
  /** At most one "N of M" line per this many ms (default 5000). */
  lineEveryMs?: number;
  /** A heartbeat line after this many ms without a line (default 30 000). */
  heartbeatMs?: number;
  clock?: ProgressClock;
}

const systemClock: ProgressClock = {
  now: () => Date.now(),
  every(ms, fn) {
    const timer = setInterval(fn, ms);
    timer.unref();
    return () => clearInterval(timer);
  },
};

const seconds = (ms: number): number => Math.round(ms / 100) / 10;

const minutes = (ms: number): number => Math.round(ms / 6000) / 10;

interface Current {
  name: string;
  startedAt: number;
  done: number | null;
  total: number | null;
  unit: string;
  /** Store requests of the operation so far (null outside a timing recorder). */
  requests: (() => number) | null;
  requestsAtStart: number;
}

interface Waiting {
  what: string;
  limitMs: number;
  since: number;
}

/** The progress of one operation: its steps' states, the running step, the lines and row writes. */
export class ProgressTracker {
  readonly #options: Required<Omit<ProgressOptions, 'clock'>>;
  readonly #clock: ProgressClock;
  readonly #steps: StepProgress[];
  #current: Current | null = null;
  #waiting: Waiting | null = null;
  #lastRowAt = Number.NEGATIVE_INFINITY;
  #lastLineAt: number;

  constructor({ clock = systemClock, rowEveryMs = 500, lineEveryMs = 5000, heartbeatMs = 30_000, ...options }: ProgressOptions) {
    this.#options = { ...options, rowEveryMs, lineEveryMs, heartbeatMs };
    this.#clock = clock;
    this.#steps = options.steps.map((name) => ({ name, state: 'pending' }));
    this.#lastLineAt = clock.now();
  }

  /** The steps as they are now (a copy). */
  steps(): StepProgress[] {
    return this.#steps.map((step) => ({ ...step }));
  }

  /** Runs `fn` with this tracker as the current one, with a heartbeat while it runs. */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    this.#options.row.steps(this.steps());
    const stop = this.#clock.every(Math.min(5000, this.#options.heartbeatMs), () => this.#beat());
    try {
      return await storage.run(this, fn);
    } finally {
      stop();
    }
  }

  startStep(name: string): void {
    const now = this.#clock.now();
    const requests = counterReader('store.requests');
    this.#waiting = null;
    this.#current = { name, startedAt: now, done: null, total: null, unit: 'items', requests, requestsAtStart: requests?.() ?? 0 };
    this.#setState(name, 'running');
    this.#options.row.stage(name);
    this.#line('[{name}] {step}: started', { event: 'step', step: name, state: 'running' });
  }

  endStep(name: string, ok: boolean): void {
    const current = this.#current?.name === name ? this.#current : null;
    const elapsedMs = current ? this.#clock.now() - current.startedAt : 0;
    const requests = current?.requests ? current.requests() - current.requestsAtStart : null;
    this.#current = null;
    this.#setState(name, ok ? 'succeeded' : 'failed');
    const fields = { event: 'step', step: name, state: ok ? 'succeeded' : 'failed', seconds: seconds(elapsedMs), elapsedMs: Math.round(elapsedMs) };
    if (requests === null) this.#line(ok ? '[{name}] {step}: done in {seconds} s' : '[{name}] {step}: failed after {seconds} s', fields);
    else this.#line(ok ? '[{name}] {step}: done in {seconds} s, {requests} store requests' : '[{name}] {step}: failed after {seconds} s, {requests} store requests', { ...fields, requests });
  }

  update({ step, done, total, unit = 'items' }: ProgressEvent): void {
    const current = this.#current;
    if (current?.name !== step) return;
    const moved = current.done !== done || current.total !== total;
    Object.assign(current, { done, total, unit });
    if (!moved) return;
    const now = this.#clock.now();
    const last = total !== null && done >= total;
    if (last || now - this.#lastRowAt >= this.#options.rowEveryMs) {
      this.#lastRowAt = now;
      this.#options.row.stage(total === null ? `${step}: ${done} ${unit}` : `${step}: ${done} of ${total} ${unit}`);
    }
    if (last || now - this.#lastLineAt >= this.#options.lineEveryMs) this.#countLine(current, 'progress');
  }

  waiting(what: string, limitMs: number): void {
    this.#waiting = { what, limitMs, since: this.#clock.now() };
    const fields = { event: 'wait', what, limitMinutes: minutes(limitMs), limitMs };
    this.#options.row.stage(`waiting for ${what} (up to ${minutes(limitMs)} min)`);
    this.#line('[{name}] waiting for {what} (up to {limitMinutes} min)', fields);
  }

  // A line when nothing was said for heartbeatMs: what runs, for how long, how far.
  #beat(): void {
    const now = this.#clock.now();
    if (now - this.#lastLineAt < this.#options.heartbeatMs) return;
    if (this.#waiting) {
      const { what, since } = this.#waiting;
      this.#line('[{name}] still waiting for {what} after {seconds} s', { event: 'heartbeat', what, seconds: seconds(now - since) });
    } else if (this.#current) {
      this.#countLine(this.#current, 'heartbeat');
    }
  }

  #countLine(current: Current, event: 'progress' | 'heartbeat'): void {
    const elapsedMs = this.#clock.now() - current.startedAt;
    const fields: Record<string, unknown> = { event, step: current.name, seconds: seconds(elapsedMs), elapsedMs: Math.round(elapsedMs) };
    const parts: string[] = [];
    if (current.done !== null) {
      Object.assign(fields, { done: current.done, unit: current.unit, ...(current.total === null ? {} : { total: current.total }) });
      parts.push(current.total === null ? '{done} {unit}' : '{done} of {total} {unit}');
    }
    if (current.requests) {
      fields.requests = current.requests() - current.requestsAtStart;
      parts.push('{requests} store requests');
    }
    const head = event === 'heartbeat' ? '[{name}] {step}: still running after {seconds} s' : '[{name}] {step}';
    this.#line(parts.length === 0 ? head : `${head}: ${parts.join(', ')}`, fields);
  }

  #setState(name: string, state: StepState): void {
    const step = this.#steps.find((candidate) => candidate.name === name);
    if (step) step.state = state;
    this.#options.row.steps(this.steps());
  }

  // `template`: fixed text with {placeholders} of `fields` (LogTape's message template).
  #line(template: string, fields: Record<string, unknown>): void {
    this.#lastLineAt = this.#clock.now();
    log('progress').info(template, { name: this.#options.name, ...fields });
  }
}

const storage = new AsyncLocalStorage<ProgressTracker>();

/** Runs `fn` as the step `name` of the current tracker: running, then succeeded (or failed when it throws). */
export async function progressStep<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const tracker = storage.getStore();
  if (!tracker) return fn();
  tracker.startStep(name);
  let ok = false;
  try {
    const value = await fn();
    ok = true;
    return value;
  } finally {
    tracker.endStep(name, ok);
  }
}

/** Reports how far the running step is ("N of M"). Without a tracker it does nothing. */
export function progress(event: ProgressEvent): void {
  storage.getStore()?.update(event);
}

/** Says that the operation waits for `what` (fixed text) up to `limitMs`; the next step ends the wait. */
export function progressWaiting(what: string, limitMs: number): void {
  storage.getStore()?.waiting(what, limitMs);
}
