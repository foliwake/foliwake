// The span layer (./traces.ts) on OpenTelemetry: phases become spans of the active trace, labels
// and counters their attributes (only those of ./attributes.ts). Loaded with ./otel.ts, only when the
// export is configured.
//
// The active span lives in a context manager of its own (not registered globally): libraries that
// use the global OpenTelemetry API never see these spans, and nothing here creates spans for them.
// Every span is started with an explicit parent.
//
// Nothing is written to a span that has ended: a child that outlives its parent keeps its counters
// to itself. Work that is meant to outlive the call that started it (an operation the executor runs
// after its submission answered) is a trace of its own, linked to the span that started it.
import { type Context, type ContextManager, type Link, ROOT_CONTEXT, type Span, SpanStatusCode, type Tracer, createContextKey, trace } from '@opentelemetry/api';

import { COUNTERS, DROPPED_KEY, ERROR_CODE_KEY, errorCode, labelAttribute, spanName } from './attributes.js';
import { isThenable } from './thenable.js';
import type { EntryMode, SpanLayer, TraceIds } from './traces.js';

export interface LayerSettings {
  /** Spans of one trace at most; later phases run without a span and are counted on the root. */
  maxSpans: number;
  /** One span per store request (FOLIWAKE_TRACE_STORE_REQUESTS=1); otherwise only counters. */
  storeSpans: boolean;
  /** The share of origin requests traced (0 to 1). */
  originRatio: number;
  random: () => number;
}

interface Open {
  span: Span;
  /** The counters of this span and its children that ended before it (COUNTERS names). */
  counters: Map<string, number>;
  parent: Open | null;
  /** The root of this span's trace; null: this span is the root (rootOf()). */
  root: Open | null;
  /** Spans of the trace so far, and phases over the budget (kept on the root). */
  spans: number;
  dropped: number;
  ended: boolean;
}

/** How a span ended: null when it succeeded; else the error code it carried, if any. */
type Failure = { code: string | null } | null;

const OPEN = createContextKey('foliwake.span');

const rootOf = (open: Open): Open => open.root ?? open;

const addTo = (counters: Map<string, number>, name: string, value: number): void => {
  counters.set(name, (counters.get(name) ?? 0) + value);
};

/** The failure of an error (or of a value a caller says failed): its code when it has one. */
const failureOf = (error: unknown): Failure => ({ code: errorCode(error) });

export function spanLayer(tracer: Tracer, manager: ContextManager, settings: LayerSettings): SpanLayer {
  const current = (): Open | undefined => manager.active().getValue(OPEN) as Open | undefined;

  /** Starts the child `name` of `parent`, or null over the trace's budget. */
  function child(name: string, parent: Open, startTime?: number): Open | null {
    const root = rootOf(parent);
    if (root.spans >= settings.maxSpans) {
      root.dropped += 1;
      return null;
    }
    root.spans += 1;
    const span = tracer.startSpan(spanName(name), startTime === undefined ? {} : { startTime }, trace.setSpan(ROOT_CONTEXT, parent.span));
    return { span, counters: new Map(), parent, root, spans: 0, dropped: 0, ended: false };
  }

  /** Starts the root `foliwake.<name>` of a new trace, linked to `from` when given. */
  function rootSpan(name: string, from: Open | null): Open {
    const links: Link[] = from ? [{ context: from.span.spanContext() }] : [];
    const span = tracer.startSpan(`foliwake.${spanName(name)}`, { root: true, links }, ROOT_CONTEXT);
    return { span, counters: new Map(), parent: null, root: null, spans: 1, dropped: 0, ended: false };
  }

  function finish(open: Open, failure: Failure): void {
    if (open.ended) return;
    open.ended = true;
    for (const [name, value] of open.counters) {
      open.span.setAttribute(COUNTERS[name], value);
      if (open.parent && !open.parent.ended) addTo(open.parent.counters, name, value);
    }
    if (failure) {
      open.span.setStatus({ code: SpanStatusCode.ERROR });
      if (failure.code) open.span.setAttribute(ERROR_CODE_KEY, failure.code);
    }
    if (open.root === null && open.dropped > 0) open.span.setAttribute(DROPPED_KEY, open.dropped);
    open.span.end();
  }

  /**
   * Runs `fn` with `open` as the active span and ends it when `fn` returns, throws or settles; a value
   * for which `failed` gives an error ends it as that failure.
   */
  function within<T>(open: Open, fn: () => T, failed?: (value: Awaited<T>) => unknown): T {
    const settle = <V>(value: V): V => {
      const error = failed?.(value as Awaited<T>);
      finish(open, error === undefined || error === null ? null : failureOf(error));
      return value;
    };
    let result: T;
    try {
      result = manager.with(manager.active().setValue(OPEN, open), fn);
    } catch (error) {
      finish(open, failureOf(error));
      throw error;
    }
    if (!isThenable(result)) return settle(result);
    const settled = Promise.resolve(result).then(
      (value) => settle(value),
      (error: unknown) => {
        finish(open, failureOf(error));
        throw error;
      },
    );
    return settled as T;
  }

  function phase<T>(name: string, fn: () => T): T {
    const parent = current();
    const open = parent ? child(name, parent) : null;
    return open ? within(open, fn) : fn();
  }

  function entry<T>(name: string, mode: EntryMode, fn: () => T, failed?: (value: Awaited<T>) => unknown): T {
    const from = current() ?? null;
    if (from && mode === 'join') return fn();
    return within(rootSpan(name, mode === 'detach' ? from : null), fn, failed);
  }

  return {
    phase,
    entry,
    start(name) {
      const parent = current();
      const open = parent ? child(name, parent) : null;
      return open ? () => finish(open, null) : () => {};
    },
    request(name, onEnd, fn) {
      if (current() || !(settings.random() < settings.originRatio)) return fn();
      const open = rootSpan(name, null);
      onEnd((status) => finish(open, status >= 500 ? { code: null } : null));
      try {
        manager.with(manager.active().setValue(OPEN, open), fn);
      } catch (error) {
        finish(open, failureOf(error));
        throw error;
      }
    },
    count(name, value) {
      const open = current();
      if (open && !open.ended && name in COUNTERS) addTo(open.counters, name, value);
    },
    label(name, value) {
      const open = current();
      const attribute = open ? labelAttribute(name, value) : null;
      if (!open || !attribute) return;
      if (!open.ended) open.span.setAttribute(...attribute);
      if (open.root && !open.root.ended) open.root.span.setAttribute(...attribute);
    },
    storeRequest(op, ms, status, bytesDown) {
      const parent = settings.storeSpans ? current() : undefined;
      const open = parent ? child(`store.${op}`, parent, Date.now() - ms) : null;
      if (!open) return;
      open.ended = true;
      open.span.setAttribute(COUNTERS['store.bytes.down'], bytesDown);
      if (status === null || status >= 500) open.span.setStatus({ code: SpanStatusCode.ERROR });
      open.span.end();
    },
    ids(): TraceIds | null {
      const open = current();
      if (!open) return null;
      const { traceId, spanId } = open.span.spanContext();
      return { trace_id: traceId, span_id: spanId };
    },
  };
}
