// Phase reports of each operation, from its exported trace in the bench's Jaeger (B1 has no per-operation
// timing report in the engine yet): span names, durations and the engine's counters aggregated into a phase
// table, the operation root's start (it precedes the executor's claim) and length, the spans the engine
// dropped, and the span count (a trace holds at most 1,000 spans). Full traces are kept only for a share of
// operations and for flagged ones, the last `keep` of each, as files.
import { readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { appendLine } from './series.mjs';

const SPAN_CAP = 1000;
const FETCH_ATTEMPTS = 20;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The operation's root span: the one named `foliwake.operation.<kind>`. */
const operationRoot = (trace) => trace.spans.find((span) => span.operationName.startsWith('foliwake.operation.'));

/** The engine's counter attributes (src/observability/attributes.ts), inclusive of children. */
const COUNTER_KEYS = ['foliwake.store.requests', 'foliwake.store.bytes.down', 'foliwake.pages.built'];
const DROPPED_KEY = 'foliwake.spans.dropped';

const tagOf = (span, key) => span.tags?.find((tag) => tag.key === key)?.value;

/** Spans arrive in batches: a trace is fetched again until its operation's root span is there. */
async function fetchTrace(jaegerPort, traceId) {
  for (let attempt = 0; attempt < FETCH_ATTEMPTS; attempt++) {
    const response = await fetch(`http://127.0.0.1:${jaegerPort}/api/traces/${traceId}`, {
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    if (response?.ok) {
      const trace = (await response.json()).data?.[0];
      if (trace && operationRoot(trace)) return trace;
    }
    await sleep(1_000);
  }
  return null;
}

function addPhase(phases, span) {
  const ms = span.duration / 1000;
  const phase = (phases[span.operationName] ??= { count: 0, totalMs: 0, maxMs: 0, counters: {} });
  phase.count += 1;
  phase.totalMs += ms;
  phase.maxMs = Math.max(phase.maxMs, ms);
  for (const key of COUNTER_KEYS) {
    const value = Number(tagOf(span, key));
    if (Number.isFinite(value)) phase.counters[key] = (phase.counters[key] ?? 0) + value;
  }
}

/**
 * The phase table of a trace ({ name: { count, totalMs, maxMs, counters } }), its operation root (start,
 * length, inclusive counters: logical store requests, bytes read, pages built) and its completeness: spans
 * dropped by the engine's budget or a trace at the span cap make it incomplete.
 */
export function summarize(trace) {
  const phases = {};
  for (const span of trace.spans) addPhase(phases, span);
  const root = operationRoot(trace) ?? null;
  const dropped = Number(root && tagOf(root, DROPPED_KEY)) || 0;
  const counters = Object.fromEntries(COUNTER_KEYS.map((key) => [key, Number(root && tagOf(root, key)) || 0]));
  return {
    spans: trace.spans.length,
    dropped,
    incomplete: trace.spans.length >= SPAN_CAP || dropped > 0,
    rootName: root?.operationName ?? null,
    rootStartMs: root ? root.startTime / 1000 : null,
    rootMs: root ? root.duration / 1000 : null,
    counters,
    phases,
  };
}

/** The phase report of one trace, or { missing: true } when it never arrived with its root. */
export async function phaseReport(jaegerPort, traceId) {
  const trace = traceId ? await fetchTrace(jaegerPort, traceId) : null;
  return trace ? summarize(trace) : { missing: true };
}

/** Removes all but the newest `keep` trace files with this prefix. */
async function rotate(dir, prefix, keep) {
  const files = (await readdir(dir)).filter((name) => name.startsWith(prefix)).sort();
  for (const name of files.slice(0, Math.max(0, files.length - keep))) await rm(path.join(dir, name));
}

/** A background collector: `add(entry)` queues a step's trace, `drain()` waits for the queue to empty. */
export function traceCollector({ jaegerPort, phasesFile, tracesDir, sampleEvery = 25, keep = 200 }) {
  const queue = [];
  let running = null;
  async function keepFull(entry, trace) {
    const category = entry.flagged ? 'flagged' : 'sample';
    if (!entry.flagged && entry.index % sampleEvery !== 0) return;
    const prefix = `${category}-`;
    const name = `${prefix}${String(entry.index).padStart(6, '0')}-${entry.step}-${entry.op}.json`;
    await writeFile(path.join(tracesDir, name), JSON.stringify(trace));
    await rotate(tracesDir, prefix, keep);
  }
  async function work() {
    while (queue.length) {
      const entry = queue.shift();
      const trace = await fetchTrace(jaegerPort, entry.trace);
      const summary = trace ? summarize(trace) : { missing: true };
      appendLine(phasesFile, { index: entry.index, step: entry.step, op: entry.op, trace: entry.trace, ...summary });
      if (trace) await keepFull(entry, trace);
    }
    running = null;
  }
  return {
    add(entry) {
      if (!entry.trace) return;
      queue.push(entry);
      running ??= work();
    },
    drain: () => running ?? Promise.resolve(),
  };
}
