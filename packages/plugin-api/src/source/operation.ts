// What every session method receives (OperationContext): cancellation and deadline, the job's
// limits, private scratch space, the engine's approved HTTP and the optional engine capabilities
// (rate-limit reports, Git repository access). DEFAULT_RATE_LIMIT_BACKOFF_MS and
// MAX_REPORTED_RETRY_AFTER_MS are runtime values of the engine entry `foliwake/plugin-api`.
import type { FetchInit } from './fetch.js';
import type { RedactingLogger } from './plugin.js';
import type { RepositoryAccess } from './repository.js';

export interface OperationContext {
  signal: AbortSignal;
  /** Epoch ms. */
  deadline: number;
  limits: OperationLimits;
  /** Private, empty, removed after the operation. */
  scratchDir: string;
  /**
   * The same private directory for every operation of one session (from
   * beginScan to the last readMedia, or one connection check); removed by
   * the engine after the session, also after cancellation, and swept after a
   * crash. Do not create other temporary directories.
   */
  scanDir?: string;
  /**
   * Approved HTTP: http(s) to public addresses only (or hosts the operator
   * allowlists), the resolved address pinned for the connection, at most 5
   * redirects to the same host without a downgrade to http (none with
   * `redirect: 'manual'`: the 3xx is returned), no redirects at
   * all for a request carrying credentials (an Authorization header or a
   * credential value), bounded request and response bodies, bounded retries
   * of GET/HEAD, the operation's deadline and cancellation. Request bodies,
   * tokens and headers are never logged. POST exists to obtain tokens, not
   * to modify source documents. Response bytes count against the job's
   * download budget (a behaviour change; exceeding it stops the job with
   * SOURCE_LIMIT_EXCEEDED). Errors name scheme and host only.
   */
  fetch: (url: string, init?: FetchInit) => Promise<Response>;
  /**
   * Reports provider-specific throttling the engine cannot see in headers
   * (e.g. a 403 whose JSON reason says a quota is exceeded) for ONE real
   * request: a `response` returned by `op.fetch` in this session (a TypeError
   * for any other response). The engine blocks that response's host family
   * for `retryAfterMs` (null: DEFAULT_RATE_LIMIT_BACKOFF_MS; at least 1 s; at
   * most MAX_REPORTED_RETRY_AFTER_MS, else a TypeError; a Retry-After the
   * response carried is never shortened):
   * - `scope: 'account'` (default): for the request's account principal only;
   * - `scope: 'host'`: for EVERY account on that host family. This is a
   *   conservative approximation, not an exact provider quota (e.g. not a
   *   Google Cloud project): it also blocks other projects and accounts that
   *   use the same family. A report can only add or lengthen blocks, never
   *   shorten or remove one.
   * Returns `{ retryAfterMs }`: the effective remaining wait for this
   * response's family and principal after merging, counting every applicable
   * block (account and host-wide, also longer ones other sources or
   * processes recorded). Every later `op.fetch` to that family by an affected
   * account — from any source and job sharing the ledger — throws an Error
   * with `code: 'SOURCE_RATE_LIMITED'` and `retryAfterMs` until the block
   * ends. Not every 403 is throttling: report only what the provider
   * documents as such. Absent on engines without the shared ledger.
   */
  reportRateLimit?: (response: Response, report?: RateLimitReport) => RateLimitReportResult;
  /**
   * DRAFT. Present when the session requested a repository during
   * create(): a new frozen object per operation, bound to this operation's
   * signal, deadline and budgets, sharing the session's pin.
   */
  repository?: RepositoryAccess;
  logger: RedactingLogger;
}

/** The budgets of one operation (OperationContext.limits). */
export interface OperationLimits {
  maxItems: number;
  maxPageBytes: number;
  maxMediaBytes: number;
  maxRequests: number;
  /** Informational: the job's download budget (op.fetch response bodies), set by the operator. */
  maxDownloadBytes?: number;
  /** Informational: the job's disk budget for scanDir + scratchDir, set by the operator. */
  maxDiskBytes?: number;
}

/** Options of OperationContext.reportRateLimit. */
export interface RateLimitReport {
  /** The provider's waiting time (ms); null/absent: DEFAULT_RATE_LIMIT_BACKOFF_MS. */
  retryAfterMs?: number | null;
  /**
   * 'account' (default): the request's account only;
   * 'host': every account on the host family (a conservative approximation).
   */
  scope?: 'account' | 'host';
}

/** What OperationContext.reportRateLimit returns. */
export interface RateLimitReportResult {
  /** The effective remaining wait (ms) for the response's family and account after merging all applicable blocks. */
  readonly retryAfterMs: number;
}
