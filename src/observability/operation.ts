// Observability of the core operations the executor runs (src/core/operations/executor.ts): each
// runs, from its claim to its outcome and cache refresh, in the context of its operation, site and
// organization (log properties, span attributes), as the root `foliwake.operation.<kind>` of a trace
// of its own: it outlives the submission that accepted it, so its spans and counters are its own;
// the trace is linked to the submitting span (a CLI command, an API mutation) when there is one.
// The ID of that trace is recorded with the operation while traces are exported (./trace-link.ts).
import type { SitePrivateValues } from '../core/runtime.js';
import { withContext } from './context.js';
import { recordActiveTrace } from './trace-link.js';
import { traceDetached } from './traces.js';

export interface ObservedOperation {
  kind: string;
  operation: string;
  site: string;
  org: string;
  /** The site's values its logs must not show. */
  privateValues: SitePrivateValues;
  /** Stores the ID of the operation's trace with the operation; called only while traces are exported. */
  recordTrace: (traceId: string) => void;
}

/** Runs `fn` (one operation's run) in the operation's context and span, its trace recorded first. */
export function observeOperation<T>({ kind, operation, site, org, privateValues, recordTrace }: ObservedOperation, fn: () => Promise<T>): Promise<T> {
  return traceDetached(`operation.${kind}`, () => {
    recordActiveTrace(recordTrace);
    return withContext({ operation, site, org }, fn, privateValues);
  });
}
