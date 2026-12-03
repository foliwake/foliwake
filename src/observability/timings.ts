// Opt-in phase timings (`--timings`, FOLIWAKE_TIMINGS=1).
//
// A recorder is active only inside withTimings(); everywhere else phase()
// calls its function directly and count() does nothing, so the default
// behaviour and output are unchanged.
//
// The report is redaction-safe by construction: it holds only phase and
// counter NAMES from a fixed vocabulary (checked against SAFE_NAME, anything
// else becomes "invalid") and finite numbers. No URL, header, key, token,
// message or content byte can enter it, whatever a caller passes.
//
// Phases nest through AsyncLocalStorage: a phase started inside another one
// (in the same async flow) is its child. A phase that runs several times is
// aggregated (count, total, max). Counters attach to the innermost phase and
// are reported inclusively (a phase's counters include its children's).
// Durations are wall-clock; work that runs concurrently inside one phase is
// summed, so children may add up to more than their parent.
//
// The same calls are the spans of a trace when traces are exported (./traces.ts):
// each phase (and the command phase of withTimings()) is a span, labels and some
// counters its attributes, with or without a timing recorder.
import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

import { setInstrumentation } from '@foliwake/versioned-repository/instrumentation';

import { spanCount, spanLabel, spanPhase, spanStart, spanStoreRequest, spansOn } from './traces.js';

/** Phase and counter names: lower-case words joined by dots or hyphens. */
export const SAFE_NAME = /^[a-z][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)*$/;
const MAX_NAME = 64;

interface Node {
  name: string;
  count: number;
  totalMs: number;
  maxMs: number;
  counters: Map<string, number>;
  children: Map<string, Node>;
}

interface Context {
  node: Node;
  /** Store accesses of this recorder (`op key` → times), for repeat counters; never reported. */
  seen: Map<string, number>;
  /** Labels of this recorder (timingLabel()), shared by every phase of it. */
  labels: Map<string, string>;
  /** The recorder's command phase: every phase of it is below. */
  top: Node;
}

const storage = new AsyncLocalStorage<Context>();

const safeName = (name: string): string => (typeof name === 'string' && name.length <= MAX_NAME && SAFE_NAME.test(name) ? name : 'invalid');

const newNode = (name: string): Node => ({ name, count: 0, totalMs: 0, maxMs: 0, counters: new Map(), children: new Map() });

function childOf(parent: Node, name: string): Node {
  const safe = safeName(name);
  let child = parent.children.get(safe);
  if (!child) {
    child = newNode(safe);
    parent.children.set(safe, child);
  }
  return child;
}

/** True while a timing recorder is active in this async flow. */
export function timingsActive(): boolean {
  return storage.getStore() !== undefined;
}

/**
 * Runs `fn` as the phase `name` of the active recorder (nested in the current
 * phase). Without an active recorder it only calls `fn`.
 */
export function phase<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const context = storage.getStore();
  if (!context) return spanPhase(safeName(name), fn);
  const node = childOf(context.node, name);
  const start = performance.now();
  const done = (): void => {
    const ms = performance.now() - start;
    node.count += 1;
    node.totalMs += ms;
    if (ms > node.maxMs) node.maxMs = ms;
  };
  return storage.run({ ...context, node }, async () => {
    try {
      return await spanPhase(node.name, fn);
    } finally {
      done();
    }
  });
}

/** phase() for synchronous work. */
export function phaseSync<T>(name: string, fn: () => T): T {
  const context = storage.getStore();
  if (!context) return spanPhase(safeName(name), fn);
  const node = childOf(context.node, name);
  const start = performance.now();
  try {
    return storage.run({ ...context, node }, () => spanPhase(node.name, fn));
  } finally {
    const ms = performance.now() - start;
    node.count += 1;
    node.totalMs += ms;
    if (ms > node.maxMs) node.maxMs = ms;
  }
}

/**
 * Starts a leaf phase `name` and returns its end function (for a block that
 * is awkward to wrap in a function). Work in between is NOT nested under it:
 * its counters and inner phases stay on the current phase. No-op without a
 * recorder. A phase that is never ended (an exception in between) is not
 * recorded.
 */
export function startPhase(name: string): () => void {
  const context = storage.getStore();
  if (!context) return spanStart(safeName(name));
  const node = childOf(context.node, name);
  const start = performance.now();
  const endSpan = spanStart(node.name);
  return () => {
    endSpan();
    const ms = performance.now() - start;
    node.count += 1;
    node.totalMs += ms;
    if (ms > node.maxMs) node.maxMs = ms;
  };
}

function counterSum(node: Node, name: string): number {
  let sum = node.counters.get(name) ?? 0;
  for (const child of node.children.values()) sum += counterSum(child, name);
  return sum;
}

/**
 * A reader of the counter `name` of the active recorder so far (its command and every phase
 * below), for progress while the work runs; null without a recorder.
 */
export function counterReader(name: string): (() => number) | null {
  const context = storage.getStore();
  if (!context) return null;
  const { top } = context;
  const key = safeName(name);
  return () => counterSum(top, key);
}

/** Adds `value` (a finite number) to the counter `name` of the current phase. */
export function count(name: string, value = 1): void {
  const context = storage.getStore();
  if ((!context && !spansOn()) || typeof value !== 'number' || !Number.isFinite(value)) return;
  const key = safeName(name);
  spanCount(key, value);
  if (!context) return;
  context.node.counters.set(key, (context.node.counters.get(key) ?? 0) + value);
}

/** Label values: IDs and revisions only (letters, digits, `_ . : -`), at most 80 characters. */
export const SAFE_LABEL = /^[A-Za-z0-9][A-Za-z0-9_.:+-]{0,79}$/;
const MAX_LABELS = 16;

/**
 * Sets the label `name` (a SAFE_NAME) of the active recorder to `value` (an
 * ID or revision matching SAFE_LABEL; anything else is recorded as
 * "invalid"). Labels identify a report (operation ID, job ID, engine
 * revision), never its content. At most MAX_LABELS per report. No-op without
 * a recorder.
 */
export function timingLabel(name: string, value: string | null | undefined): void {
  if (value === null || value === undefined) return;
  spanLabel(name, value);
  const context = storage.getStore();
  if (!context) return;
  const key = safeName(name);
  if (!context.labels.has(key) && context.labels.size >= MAX_LABELS) return;
  context.labels.set(key, typeof value === 'string' && SAFE_LABEL.test(value) ? value : 'invalid');
}

/**
 * Counts one store access for repeat detection: the second and later access of
 * the same (operation, key) in one recorder adds 1 to `store.repeat.<op>` of the
 * current phase (and `store.repeat`). The key itself is kept only in memory for
 * the run and never enters the report. No-op without a recorder.
 */
export function countAccess(op: string, key: string): void {
  const context = storage.getStore();
  if (!context) return;
  const id = `${op} ${key}`;
  const times = (context.seen.get(id) ?? 0) + 1;
  context.seen.set(id, times);
  if (times > 1) {
    count('store.repeat');
    count(`store.repeat.${op}`);
  }
}

// The store and record code of @foliwake/versioned-repository counts through this recorder (R3 D4).
// Registered when this module loads: a recorder exists only inside withTimings(), defined here.
// Store requests are spans too when traces are exported with FOLIWAKE_TRACE_STORE_REQUESTS=1 (./traces.ts).
setInstrumentation({ count, countAccess, request: spanStoreRequest });

export interface TimingPhase {
  /** Slash-separated phase names from the root (the command) down. */
  path: string;
  count: number;
  totalMs: number;
  /** totalMs minus the children's totalMs (0 or more; see the module note on concurrency). */
  selfMs: number;
  maxMs: number;
  /** Inclusive: this phase's counters plus every descendant's. */
  counters: Record<string, number>;
}

export interface TimingReport {
  schema: 'foliwake-timings/1';
  command: string;
  startedAt: string;
  totalMs: number;
  cpuMs: { user: number; system: number };
  phases: TimingPhase[];
  /** Every counter of the run (the root's inclusive counters). */
  totals: Record<string, number>;
  /** Identifying labels (timingLabel(); IDs only), when any were set. */
  labels?: Record<string, string>;
  /** Time between the request's acceptance and the start of this report's work (queue wait), when the caller knows it. Not part of totalMs. */
  queuedMs?: number;
}

export interface TimingOptions {
  /** Labels set before the work starts (same rules as timingLabel()). */
  labels?: Record<string, string | null | undefined>;
  /** Queue wait before this work started (ms; reported separately from totalMs). */
  queuedMs?: number;
}

const round = (ms: number): number => Math.round(ms * 10) / 10;

function inclusive(node: Node): Map<string, number> {
  const out = new Map(node.counters);
  for (const child of node.children.values()) {
    for (const [key, value] of inclusive(child)) out.set(key, (out.get(key) ?? 0) + value);
  }
  return out;
}

const sorted = (counters: Map<string, number>): Record<string, number> => Object.fromEntries([...counters].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

function flatten(node: Node, prefix: string, out: TimingPhase[]): void {
  for (const child of node.children.values()) {
    if (child.count === 0 && child.children.size === 0) continue; // started, never ended
    const path = prefix ? `${prefix}/${child.name}` : child.name;
    const childrenMs = [...child.children.values()].reduce((sum, c) => sum + c.totalMs, 0);
    out.push({ path, count: child.count, totalMs: round(child.totalMs), selfMs: round(Math.max(0, child.totalMs - childrenMs)), maxMs: round(child.maxMs), counters: sorted(inclusive(child)) });
    flatten(child, path, out);
  }
}

/**
 * Runs `fn` with a fresh recorder whose root phase is `command`; resolves to
 * its value and the report (also when `fn` throws: the report is passed to
 * `onReport` before the error propagates).
 *
 * Reporting never changes the outcome: when `onReport` throws or rejects
 * (e.g. FOLIWAKE_TIMINGS_FILE names a missing directory), `onReportError`
 * receives that error and `fn`'s own value or error is still what this
 * resolves or rejects with. The default writes a one-line warning to stderr
 * with the error code only (never a path, message or report content).
 */
export async function withTimings<T>(
  command: string,
  fn: () => Promise<T>,
  onReport: (report: TimingReport) => void | Promise<void>,
  onReportError: (error: unknown) => void = warnReportFailure,
  options: TimingOptions = {},
): Promise<T> {
  const root = newNode('root');
  const node = childOf(root, command);
  const startedAt = new Date().toISOString();
  const cpu = process.cpuUsage();
  const start = performance.now();
  const labels = new Map<string, string>();
  let value: T;
  try {
    value = await storage.run({ node, seen: new Map(), labels, top: node }, async () => {
      for (const [name, label] of Object.entries(options.labels ?? {})) timingLabel(name, label);
      return spanPhase(node.name, fn);
    });
  } finally {
    const ms = performance.now() - start;
    node.count = 1;
    node.totalMs = ms;
    node.maxMs = ms;
    const used = process.cpuUsage(cpu);
    const phases: TimingPhase[] = [];
    flatten(root, '', phases);
    try {
      const report: TimingReport = { schema: 'foliwake-timings/1', command: node.name, startedAt, totalMs: round(ms), cpuMs: { user: round(used.user / 1000), system: round(used.system / 1000) }, phases, totals: sorted(inclusive(node)) };
      if (labels.size) report.labels = Object.fromEntries([...labels].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
      if (typeof options.queuedMs === 'number' && Number.isFinite(options.queuedMs)) report.queuedMs = round(Math.max(0, options.queuedMs));
      await onReport(report);
    } catch (error) {
      try {
        onReportError(error);
      } catch {
        // a failing warning must not change the outcome either
      }
    }
  }
  return value;
}

/** Default report-failure handler: a one-line stderr warning naming only the error code. */
export function warnReportFailure(error: unknown): void {
  const code = typeof (error as { code?: unknown })?.code === 'string' && SAFE_CODE.test((error as { code: string }).code) ? (error as { code: string }).code : 'error';
  process.stderr.write(`Warning: the timing report could not be written (${code}); the command's result and exit status are unaffected.\n`);
}
const SAFE_CODE = /^[A-Z][A-Z0-9_]{0,31}$/;

/** A short human-readable table of a report (stderr of `--timings` without --json). */
export function formatTimings(report: TimingReport): string {
  const lines = [`Timings of ${report.command}: ${report.totalMs} ms wall, cpu ${report.cpuMs.user} ms user + ${report.cpuMs.system} ms system`];
  for (const p of report.phases) {
    const depth = p.path.split('/').length - 1;
    const name = `${'  '.repeat(depth)}${p.path.split('/').at(-1)}`;
    const counters = Object.entries(p.counters)
      .map(([k, v]) => `${k}=${Math.round(v)}`)
      .join(' ');
    lines.push(`  ${name.padEnd(40)} ${String(p.totalMs).padStart(10)} ms  ×${p.count}${counters ? `  ${counters}` : ''}`);
  }
  return lines.join('\n');
}

/** Whether the environment asks for timings (FOLIWAKE_TIMINGS=1 or FOLIWAKE_TIMINGS_FILE). */
export function timingsRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.FOLIWAKE_TIMINGS === '1' || Boolean(env.FOLIWAKE_TIMINGS_FILE);
}
