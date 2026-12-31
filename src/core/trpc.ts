// The tRPC set-up every procedure goes through. The order in a procedure is
// always: the input schema, then permissions, then the work.
import { type TRPCError, initTRPC } from '@trpc/server';

import { traceEntry } from '../observability/traces.js';
import { type CoreError, CoreFailure, refusal, toCoreFailure } from './errors.js';
import type { Grant } from './grants.js';
import type { CoreRuntime } from './runtime.js';

export interface CoreContext {
  runtime: CoreRuntime;
  grant: Grant | null;
  /** Set only by createOperatorCaller: the CLI on the server itself, which may raise the limits of an inspection. */
  localOperator?: boolean;
  /** Whether the class of the caller's sign-in key may call a procedure (src/http/key-classes.ts); absent: any. */
  keyMayCall?: (procedure: string) => boolean;
}

/** Reads with large inputs travel alone by POST. Keep them out of mutation traces. */
const POST_READS = new Set(['redirects.testBatch', 'redirects.review']);
const ALONE: ReadonlySet<string> = new Set(['sites.storageGraph', ...POST_READS]);

/** Refuses a tRPC batch that names such a procedure, before any procedure of it is called. */
export function requireBatchable(procedures: readonly string[]): void {
  if (!procedures.some((path) => ALONE.has(path))) return;
  throw refusal('INSPECT_NOT_BATCHABLE', 'invalid', 'Ask for this operation alone.');
}

/**
 * A procedure this server does not have: the client is newer than the server (or mistyped). Core
 * never raises tRPC's own NOT_FOUND otherwise; its own not-found errors are CoreFailures.
 */
const procedureUnknown = (path: string | undefined): CoreError => ({
  code: 'PROCEDURE_UNKNOWN',
  category: 'not_found',
  retryable: false,
  message: `This server has no operation ${path ?? '(none named)'}; the client is newer than the server.`,
});

function coreErrorOf(error: TRPCError, path: string | undefined): CoreError | null {
  if (error instanceof CoreFailure) return error.coreError;
  return error.code === 'NOT_FOUND' ? procedureUnknown(path) : null;
}

const t = initTRPC.context<CoreContext>().create({
  // `isDev` would add stack traces, with their paths, to the error data.
  isDev: false,
  errorFormatter: ({ shape, error, path }) => ({
    ...shape,
    data: { ...shape.data, coreError: coreErrorOf(error, path) },
  }),
});

const translateErrors = t.middleware(async ({ next }) => {
  const result = await next();
  if (!result.ok) throw toCoreFailure(result.error);
  return result;
});

/** A procedure's path as a span name: `content.adoptPages` → `content.adopt-pages`. */
const entryName = (path: string): string => path.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

// A mutation is an entry of a trace (src/observability/traces.ts): the root `foliwake.<path>` when
// it is called with no trace active (the API server), nothing more inside one (a CLI command). Reads
// are not traced. A refused or failed mutation resolves `next()` to `{ ok: false, error }`: its root
// ends as that error (status and code).
const failedResult = (result: { ok: boolean; error?: unknown }): unknown => (result.ok ? null : result.error);
const traced = t.middleware(({ type, path, next }) =>
  type === 'mutation' && !POST_READS.has(path) ? traceEntry(entryName(path), next, failedResult) : next(),
);

export const router = t.router;
export const createCallerFactory = t.createCallerFactory;
export const procedure = t.procedure.use(traced).use(translateErrors);
