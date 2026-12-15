// Phase reports of each operation, from its exported trace in the bench's Jaeger (B1 has no per-operation
// timing report in the engine yet): span names and durations aggregated into a phase table, the root span's
// start (the executor's claim) and length, and the span count (a trace holds at most 1,000 spans: a trace at
// the cap is marked possibly incomplete). Full traces are kept only for a share of operations and for flagged
// ones, the last `keep` of each, as files.
import { readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { appendLine } from './series.mjs';

const SPAN_CAP = 1000;
const FETCH_ATTEMPTS = 20;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Spans arrive in batches: a trace counts only once its operation's root span is there. */
const hasOperationRoot = (trace) => trace.spans.some((span) => span.operationName.startsWith('foliwake.operation.'));

async function fetchTrace(jaegerPort, traceId) {
  for (let attempt = 0; attempt < FETCH_ATTEMPTS; attempt++) {
    const response = await fetch(`http://127.0.0.1:${jaegerPort}/api/traces/${traceId}`, {
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    if (response?.ok) {
      const trace = (await response.json()).data?.[0];
      if (trace && hasOperationRoot(trace)) return trace;
    }
    await sleep(1_000);
  }
  return null;
}

/** The phase table of a trace: { name: { count, totalMs, maxMs } }, plus its root span. */
export function summarize(trace) {
  const phases = {};
  const ids = new Set(trace.spans.map((span) => span.spanID));
  let root = null;
  for (const span of trace.spans) {
    const ms = span.duration / 1000;
    const phase = (phases[span.operationName] ??= { count: 0, totalMs: 0, maxMs: 0 });
    phase.count += 1;
    phase.totalMs += ms;
    phase.maxMs = Math.max(phase.maxMs, ms);
    const parent = (span.references ?? []).find((reference) => reference.refType === 'CHILD_OF');
    if (!parent || !ids.has(parent.spanID)) root ??= span;
  }
  return {
    spans: trace.spans.length,
    incomplete: trace.spans.length >= SPAN_CAP,
    rootName: root?.operationName ?? null,
    rootStartMs: root ? root.startTime / 1000 : null,
    rootMs: root ? root.duration / 1000 : null,
    phases,
  };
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
