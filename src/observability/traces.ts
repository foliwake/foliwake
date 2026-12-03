// Trace spans of the engine, derived from what the code records already: one phase() is one span
// (./timings.ts), its timing labels and withContext() identifiers are span attributes, its counters
// are attributes when the span ends. There is no tracing API of its own for call sites.
//
// This module holds no OpenTelemetry code: it forwards to the span layer that ./otel.ts registers
// when the export is configured (./export.ts, only with OTEL_EXPORTER_OTLP_ENDPOINT). Without it
// every function here calls its work directly or does nothing.
//
// Spans exist only inside a trace, and a trace starts only at an entry: a CLI command, a core
// mutation of the API, an operation the executor runs (a trace of its own, linked to its submitter), a dashboard job, an editor-integration
// command, or (sampled, by default never) a request to a site's origin. A phase outside any trace
// (a library call, a test) is no span.
import type { ServerResponse } from 'node:http';

/** The identifiers of the active span, for log records (./sinks.ts). */
export interface TraceIds {
  trace_id: string;
  span_id: string;
}

/**
 * How an entry relates to a trace already active: `join` adds nothing to it (a mutation inside a CLI
 * command); `detach` starts a trace of its own, linked to the active span (work that outlives the call
 * that started it). Without an active trace both start a new one.
 */
export type EntryMode = 'join' | 'detach';

/** What ./otel.ts implements. Names are SAFE_NAME phase names already (./timings.ts). */
export interface SpanLayer {
  /** `fn` as a child span `name` of the active span; without one, only `fn`. */
  phase<T>(name: string, fn: () => T): T;
  /** A leaf span `name` of the active span, ended by the returned function; without one, a no-op. */
  start(name: string): () => void;
  /**
   * `fn` as the entry `name`: the root `foliwake.<name>` of a new trace, or (`join`, inside a trace)
   * only `fn`. A value for which `failed` gives an error ends the root as that failure.
   */
  entry<T>(name: string, mode: EntryMode, fn: () => T, failed?: (value: Awaited<T>) => unknown): T;
  /** A sampled entry for a request: like entry() without nesting; `onEnd` gives the end with the response status. */
  request(name: string, onEnd: (end: (status: number) => void) => void, fn: () => void): void;
  count(name: string, value: number): void;
  label(name: string, value: string): void;
  /** One store request that took `ms` (status null: no response): a span when store spans are on. */
  storeRequest(op: string, ms: number, status: number | null, bytesDown: number): void;
  ids(): TraceIds | null;
}

let layer: SpanLayer | null = null;

/** Registers the span layer of the configured export (./export.ts); null: none. */
export function setSpanLayer(next: SpanLayer | null): void {
  layer = next;
}

/** True while spans are recorded in this process. */
export function spansOn(): boolean {
  return layer !== null;
}

export function spanPhase<T>(name: string, fn: () => T): T {
  return layer ? layer.phase(name, fn) : fn();
}

const NO_END = (): void => {};

export function spanStart(name: string): () => void {
  return layer ? layer.start(name) : NO_END;
}

export function spanCount(name: string, value: number): void {
  layer?.count(name, value);
}

export function spanLabel(name: string, value: string): void {
  layer?.label(name, value);
}

export function spanStoreRequest(op: string, ms: number, status: number | null, bytesDown: number): void {
  layer?.storeRequest(op, ms, status, bytesDown);
}

/** The trace and span ID of the active span, or null. */
export function traceIds(): TraceIds | null {
  return layer ? layer.ids() : null;
}

/**
 * Runs `fn` as the entry `name` (a CLI command, a core mutation): the root `foliwake.<name>` of a
 * new trace when no span is active; inside a trace, only `fn` (the enclosing entry names it).
 * `failed`: the error a resolved value stands for (a tRPC result `{ ok: false }`), if any.
 */
export function traceEntry<T>(name: string, fn: () => T, failed?: (value: Awaited<T>) => unknown): T {
  return layer ? layer.entry(name, 'join', fn, failed) : fn();
}

/**
 * Runs `fn` (work that may outlive the call that starts it) as the root `foliwake.<name>` of a trace
 * of its own, linked to the active span when there is one.
 */
export function traceDetached<T>(name: string, fn: () => T): T {
  return layer ? layer.entry(name, 'detach', fn) : fn();
}

/**
 * Runs `fn` (which answers `res`) as a sampled request entry `name`: the root of a new trace for the
 * configured share of requests (FOLIWAKE_TRACE_ORIGIN_RATIO, default 0), ended when the response closes.
 */
export function traceRequest(name: string, res: ServerResponse, fn: () => void): void {
  if (!layer) return fn();
  layer.request(name, (end) => res.once('close', () => end(res.statusCode)), fn);
}
