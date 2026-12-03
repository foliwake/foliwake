// Client-side instrumentation for the W7 storage benchmark.
//
// The engine's own S3 adapter (src/store/s3.ts, via dist/) is used unchanged: it accepts an
// injectable `fetch`, so every PHYSICAL request (including its own 429 retries) passes through
// `meter.fetch`, and every LOGICAL store call passes through the wrapper returned by
// `meter.wrapStore`. New TCP connections are counted from Node's built-in undici diagnostics
// channel. Only operation names, statuses, sizes and durations are recorded — never a key,
// URL, header, credential or body byte.
import { AsyncLocalStorage } from 'node:async_hooks';
import dc from 'node:diagnostics_channel';
import { performance } from 'node:perf_hooks';

const NULL_BODY = new Set([101, 204, 205, 304]);

/** Physical operation name of a signed S3 request (mirrors s3.ts's request shapes). */
export function physicalOp(request) {
  const m = request.method;
  if (m === 'HEAD') return 'head';
  if (m === 'GET') return 'get';
  if (m === 'DELETE') return 'delete';
  if (m === 'PUT') {
    if (request.headers.get('if-none-match') === '*') return 'put-create-only';
    if (request.headers.get('if-match')) return 'put-if-match';
    return 'put';
  }
  return 'other';
}

let connectedSubscribers = 0;
const connectionListeners = new Set();
function onConnected() {
  for (const listener of connectionListeners) listener();
}

/**
 * A meter records physical attempts and logical operations into the currently open window.
 * `fetchImpl` defaults to globalThis.fetch (tests inject a fake).
 */
export function createMeter({ fetchImpl = globalThis.fetch, now = () => performance.now() } = {}) {
  const logical = new AsyncLocalStorage();
  let window = null;
  const listener = () => {
    if (window) window.connections += 1;
  };
  connectionListeners.add(listener);
  if (connectedSubscribers++ === 0) dc.subscribe('undici:client:connected', onConnected);

  function open(label) {
    window = { label, startedAt: now(), endedAt: null, connections: 0, attempts: [], ops: [] };
    return window;
  }
  function close() {
    const w = window;
    if (w) w.endedAt = now();
    window = null;
    return w;
  }

  async function fetch(request) {
    const op = physicalOp(request);
    // Upload size is read from a clone before the clock starts (the adapter sends whole buffers).
    const up = request.body ? (await request.clone().arrayBuffer()).byteLength : 0;
    const scope = logical.getStore();
    const started = now();
    let entry;
    try {
      const response = await fetchImpl(request);
      const body = Buffer.from(await response.arrayBuffer());
      entry = { op, status: response.status, ms: now() - started, up, down: body.length };
      return new Response(NULL_BODY.has(response.status) || request.method === 'HEAD' ? null : body, { status: response.status, statusText: response.statusText, headers: response.headers });
    } catch (error) {
      entry = { op, status: 'error', ms: now() - started, up, down: 0, error: error?.cause?.code ?? error?.name ?? 'Error' };
      throw error;
    } finally {
      if (scope) {
        scope.attempts += 1;
        scope.attemptMs += entry.ms;
        if (entry.status === 429) scope.throttled += 1;
      }
      window?.attempts.push(entry);
    }
  }

  function wrapStore(store) {
    const timed = (name, fn) => async (...args) => {
      const scope = { attempts: 0, attemptMs: 0, throttled: 0 };
      const started = now();
      let outcome = 'error';
      try {
        const result = await logical.run(scope, () => fn(...args));
        outcome = result?.status ?? 'ok';
        return result;
      } catch (error) {
        outcome = `throw:${error?.kind ?? error?.name ?? 'Error'}`;
        throw error;
      } finally {
        const ms = now() - started;
        // backoffMs: logical time not spent inside a physical attempt (the adapter's 429 sleeps).
        window?.ops.push({ op: name, outcome, ms, attempts: scope.attempts, throttled: scope.throttled, backoffMs: Math.max(0, ms - scope.attemptMs) });
      }
    };
    return {
      kind: store.kind,
      get: timed('get', (key) => store.get(key)),
      putCreateOnly: timed('putCreateOnly', (key, bytes, type) => store.putCreateOnly(key, bytes, type)),
      putIfMatch: timed('putIfMatch', (key, bytes, token, type) => store.putIfMatch(key, bytes, token, type)),
    };
  }

  function dispose() {
    connectionListeners.delete(listener);
    if (--connectedSubscribers === 0) dc.unsubscribe('undici:client:connected', onConnected);
  }

  return { fetch, wrapStore, open, close, dispose, get window() { return window; } };
}

/** Summary of one closed window: counts, bytes, reuse, retries. Durations stay in the samples. */
export function summarizeWindow(w) {
  const byOp = {};
  const byStatus = {};
  let up = 0;
  let down = 0;
  for (const a of w.attempts) {
    byOp[a.op] = (byOp[a.op] ?? 0) + 1;
    byStatus[a.status] = (byStatus[a.status] ?? 0) + 1;
    up += a.up;
    down += a.down;
  }
  const retried = w.ops.filter((o) => o.attempts > 1);
  return {
    label: w.label,
    wallMs: w.endedAt - w.startedAt,
    logicalOps: w.ops.length,
    physicalRequests: w.attempts.length,
    physicalRetries: w.ops.reduce((n, o) => n + Math.max(0, o.attempts - 1), 0),
    opsRetried: retried.length,
    throttled429: w.attempts.filter((a) => a.status === 429).length,
    backoffMs: w.ops.reduce((n, o) => n + (o.attempts > 1 ? o.backoffMs : 0), 0),
    newConnections: w.connections,
    bytesUp: up,
    bytesDown: down,
    byOp,
    byStatus,
  };
}

/** Distribution WITHOUT percentiles: n, every sample (rounded), median, min, max. */
export function distribution(values, { keepSamples = true, digits = 1 } = {}) {
  const r = (v) => Math.round(v * 10 ** digits) / 10 ** digits;
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) return { n: 0, median: null, min: null, max: null, samples: [] };
  const median = n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  const out = { n, median: r(median), min: r(sorted[0]), max: r(sorted[n - 1]) };
  if (keepSamples) out.samples = values.map(r);
  return out;
}

/** Runs fn over items with at most `limit` in flight; resolves in input order. */
export async function runLimited(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(lanes);
  return results;
}
