// Bounded aggregate store metrics (speed work package W0).
//
// One module for every number the S3 adapter reports about its requests:
//
//   logical   one store call (get / putCreateOnly / putIfMatch / headBucket /
//             createBucket / deleteObject), including its throttling retries;
//   physical  one HTTP attempt (a logical call that was answered 429 and
//             retried has several);
//   throttled 429 answers; retries: re-sent attempts; backoff: time slept
//             between them;
//   ms        wall time of physical attempts and of logical calls;
//   bytes     request and response bodies;
//   class     a coarse key class from a fixed vocabulary (KEY_CLASSES).
//
// Two sinks, both aggregate-only and bounded by construction (fixed op and
// class vocabularies, numbers only): the instrumentation sink (../instrumentation.ts;
// Foliwake registers its timing recorder there; counters e.g. `store.logical.get`,
// `store.class.refs.ms`; nothing without a recorder), and an optional explicit
// collector (createStoreMetrics(), passed as `metrics` to createS3Store) for
// benchmarks that run without a recorder. No key, URL, header, credential or
// body ever enters either sink; keys are only classified.
import { count } from '../instrumentation.js';

/** Store operations (the adapter's vocabulary; anything else is `other`). */
export const STORE_OPS = ['get', 'putcreateonly', 'putifmatch', 'headbucket', 'createbucket', 'deleteobject', 'other'] as const;
export type StoreOp = (typeof STORE_OPS)[number];

/** Key classes: `preview/` + the base class for preview-namespace keys. */
export const KEY_CLASSES = ['bucket', 'refs', 'binding', 'records', 'provenance', 'blobs', 'media', 'code', 'probe', 'other', 'preview/refs', 'preview/records', 'preview/provenance', 'preview/blobs', 'preview/media', 'preview/other'] as const;
export type KeyClass = (typeof KEY_CLASSES)[number];

const OPS: ReadonlySet<string> = new Set(STORE_OPS);
const CLASSES: ReadonlySet<string> = new Set(KEY_CLASSES);

export function opName(op: string): StoreOp {
  const lower = String(op).toLowerCase();
  return (OPS.has(lower) ? lower : 'other') as StoreOp;
}

/** The coarse class of a store key (never the key itself). `null`: a bucket-level request. */
export function keyClass(key: string | null): KeyClass {
  if (key === null || key === '') return 'bucket';
  if (key === 'site.json') return 'binding';
  const preview = key.startsWith('preview/');
  const rest = preview ? key.slice('preview/'.length) : key;
  const base = rest.startsWith('refs/')
    ? 'refs'
    : rest.startsWith('provenance/')
      ? 'provenance'
      : /^(content-releases|site-releases|code-releases|code-provenance)\//.test(rest)
        ? 'records'
        : rest.startsWith('blobs/')
          ? 'blobs'
          : rest.startsWith('media/')
            ? 'media'
            : rest.startsWith('code/')
              ? 'code'
              : rest.startsWith('_probe/')
                ? 'probe'
                : 'other';
  if (!preview) return base as KeyClass;
  const scoped = `preview/${base}`;
  return (CLASSES.has(scoped) ? scoped : 'preview/other') as KeyClass;
}

interface Bucket {
  count: number;
  ms: number;
}
const bucket = (): Bucket => ({ count: 0, ms: 0 });

export interface StoreMetricsSnapshot {
  schema: 'foliwake-store-metrics/1';
  logical: { count: number; ms: number; byOp: Partial<Record<StoreOp, Bucket>>; byClass: Partial<Record<KeyClass, Bucket>> };
  physical: { count: number; ms: number; byOp: Partial<Record<StoreOp, Bucket>>; byClass: Partial<Record<KeyClass, Bucket>>; byStatus: Record<string, number>; errors: number };
  throttled: number;
  retries: number;
  backoffMs: number;
  bytes: { up: number; down: number };
}

/** An explicit, process-local collector (benchmarks; W7). Aggregates only; size bounded by the fixed vocabularies. */
export interface StoreMetrics {
  physical(event: PhysicalEvent): void;
  logical(event: LogicalEvent): void;
  backoff(ms: number): void;
  snapshot(): StoreMetricsSnapshot;
  reset(): void;
}

export interface PhysicalEvent {
  op: string;
  key: string | null;
  /** HTTP status, or null when no response arrived (transport error / timeout). */
  status: number | null;
  ms: number;
  up: number;
  down: number;
}

export interface LogicalEvent {
  op: string;
  key: string | null;
  ms: number;
  attempts: number;
}

/** Status classes kept in byStatus (bounded): exact codes that matter, the rest by hundred. */
const statusName = (status: number | null): string => (status === null ? 'none' : [200, 204, 304, 404, 409, 412, 429, 500, 501, 503].includes(status) ? String(status) : `${Math.floor(status / 100)}xx`);

export function createStoreMetrics(): StoreMetrics {
  let state = empty();
  function empty() {
    return { lCount: 0, lMs: 0, lOp: new Map<StoreOp, Bucket>(), lClass: new Map<KeyClass, Bucket>(), pCount: 0, pMs: 0, pOp: new Map<StoreOp, Bucket>(), pClass: new Map<KeyClass, Bucket>(), status: new Map<string, number>(), errors: 0, throttled: 0, retries: 0, backoffMs: 0, up: 0, down: 0 };
  }
  const add = <K>(map: Map<K, Bucket>, k: K, ms: number): void => {
    const b = map.get(k) ?? bucket();
    b.count += 1;
    b.ms += ms;
    map.set(k, b);
  };
  const round = (b: Bucket): Bucket => ({ count: b.count, ms: Math.round(b.ms * 10) / 10 });
  const obj = <K extends string>(map: Map<K, Bucket>): Partial<Record<K, Bucket>> => Object.fromEntries([...map].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, round(v)])) as Partial<Record<K, Bucket>>;
  return {
    physical(e) {
      const ms = finite(e.ms);
      state.pCount += 1;
      state.pMs += ms;
      add(state.pOp, opName(e.op), ms);
      add(state.pClass, keyClass(e.key), ms);
      const s = statusName(e.status);
      state.status.set(s, (state.status.get(s) ?? 0) + 1);
      if (e.status === null) state.errors += 1;
      if (e.status === 429) state.throttled += 1;
      state.up += finite(e.up);
      state.down += finite(e.down);
    },
    logical(e) {
      const ms = finite(e.ms);
      state.lCount += 1;
      state.lMs += ms;
      add(state.lOp, opName(e.op), ms);
      add(state.lClass, keyClass(e.key), ms);
      if (e.attempts > 1) state.retries += e.attempts - 1;
    },
    backoff(ms) {
      state.backoffMs += finite(ms);
    },
    snapshot() {
      return {
        schema: 'foliwake-store-metrics/1',
        logical: { count: state.lCount, ms: Math.round(state.lMs * 10) / 10, byOp: obj(state.lOp), byClass: obj(state.lClass) },
        physical: { count: state.pCount, ms: Math.round(state.pMs * 10) / 10, byOp: obj(state.pOp), byClass: obj(state.pClass), byStatus: Object.fromEntries([...state.status].sort(([a], [b]) => (a < b ? -1 : 1))), errors: state.errors },
        throttled: state.throttled,
        retries: state.retries,
        backoffMs: Math.round(state.backoffMs * 10) / 10,
        bytes: { up: state.up, down: state.down },
      };
    },
    reset() {
      state = empty();
    },
  };
}

const finite = (n: number): number => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0);

// ---------------------------------------------------------------- recorder counters

/**
 * Reports one physical attempt to the active timing recorder (and `sink`).
 * Counter names (in addition to the adapter's existing `store.requests*` and
 * `store.bytes.*`): `store.physical.ms`, `store.physical.<op>.ms`,
 * `store.class.<class>` / `.ms`, `store.status.<status>`, `store.throttled`,
 * `store.errors`.
 */
export function recordPhysical(event: PhysicalEvent, sink?: StoreMetrics | null): void {
  sink?.physical(event);
  const ms = finite(event.ms);
  const op = opName(event.op);
  const cls = keyClass(event.key).replace('/', '-'); // counter names have no slash
  count('store.physical.ms', ms);
  count(`store.physical.${op}.ms`, ms);
  count(`store.class.${cls}`);
  count(`store.class.${cls}.ms`, ms);
  count(`store.status.${statusName(event.status)}`);
  if (event.status === 429) count('store.throttled');
  if (event.status === null) count('store.errors');
}

/** One logical store call: `store.logical`, `store.logical.<op>`, `.ms`, `store.retries`. */
export function recordLogical(event: LogicalEvent, sink?: StoreMetrics | null): void {
  sink?.logical(event);
  const ms = finite(event.ms);
  const op = opName(event.op);
  count('store.logical');
  count(`store.logical.${op}`);
  count('store.logical.ms', ms);
  count(`store.logical.${op}.ms`, ms);
  if (event.attempts > 1) count('store.retries', event.attempts - 1);
}

/** Time slept before a throttling retry: `store.backoff-ms`. */
export function recordBackoff(ms: number, sink?: StoreMetrics | null): void {
  sink?.backoff(ms);
  count('store.backoff-ms', finite(ms));
}
