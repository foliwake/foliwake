// Counters of the store and record code (store requests, uploads, capability probes, shared records),
// and the store's physical requests (operation name, duration, status, size) for an application's spans.
//
// The package does not depend on any application: by default these counters do nothing. An
// application that records timings registers its own `count` and `countAccess` once with
// setInstrumentation (Foliwake does so when src/observability/timings.ts is loaded). The callbacks run
// synchronously in the caller's context, so an application recorder that uses AsyncLocalStorage
// attributes each counter to the caller's current phase exactly as a direct call would.
//
// The explicit StoreMetrics collector (./store/metrics, `sink` parameter) is separate and does not go
// through this module.

export interface InstrumentationSink {
  /** Adds `value` (a finite number) to the counter `name`. */
  count(name: string, value?: number): void;
  /** Records one store access of (`op`, `key`) for repeat detection; the key is never reported. */
  countAccess(op: string, key: string): void;
  /**
   * One physical store request of `op` (lower-case operation name) that took `ms` and answered
   * `status` (null: no response) with `bytesDown` bytes; optional. Never given the key or URL.
   */
  request?(op: string, ms: number, status: number | null, bytesDown: number): void;
}

const NONE: InstrumentationSink = { count() {}, countAccess() {} };
let sink: InstrumentationSink = NONE;

/** Registers the sink; a later registration replaces an earlier one (one sink per process). */
export function setInstrumentation(next: InstrumentationSink): void {
  sink = next;
}

/** Tests only: back to the default no-op sink. */
export function resetInstrumentation(): void {
  sink = NONE;
}

export function count(name: string, value = 1): void {
  sink.count(name, value);
}

export function countAccess(op: string, key: string): void {
  sink.countAccess(op, key);
}

export function storeRequest(op: string, ms: number, status: number | null, bytesDown: number): void {
  sink.request?.(op, ms, status, bytesDown);
}
