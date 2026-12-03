// A plugin exception as a source-scoped failure (moved from coordinator.ts with the job plumbing):
// the documented codes pass through, any other exception is a generic SOURCE_SYNC_FAILED.
import { stripUrlPaths } from './secrets.js';
import { JobFailure } from './job-errors.js';
import type { JobContext } from './sync-job.js';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

// A documented retryAfterMs on a plugin exception or result (kept as reported, GAQ-14).
function retryAfterOf(value: unknown): number | null {
  const ms: unknown = isRecord(value) ? value.retryAfterMs : undefined;
  return typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? Math.ceil(ms) : null;
}

/** The six session methods, called only through Reflect with unknown results. */
/**
 * Codes a plugin may put on an exception thrown by any method (`error.code`),
 * mapped by the engine as they are. Messages are scrubbed of
 * credential values; any other exception is a generic SOURCE_SYNC_FAILED.
 */
export const PLUGIN_EXCEPTION_CODES: readonly string[] = Object.freeze([
  'SOURCE_UNAUTHORIZED',
  'SOURCE_FORBIDDEN',
  'SOURCE_UNAVAILABLE',
  'SOURCE_RATE_LIMITED',
  'SOURCE_CHANGED',
  'SOURCE_UNSUPPORTED',
  'SOURCE_LIMIT_EXCEEDED',
  'SOURCE_ITEM_MISSING',
  'SOURCE_CONFIG_INVALID',
  // Git acquisition draft: every documented RepositoryFailure code passes through unchanged.
  'SOURCE_INVALID_OUTPUT',
  'SOURCE_CANCELLED',
]);

// A plugin exception as a source-scoped failure, never empty content.
export function pluginFailure(
  job: Pick<JobContext, 'plugin' | 'redact'>,
  operation: string,
  error: unknown,
): JobFailure {
  const code: unknown = isRecord(error) ? error.code : undefined;
  // The message only: no stack, no nested `cause`; URL paths and queries removed.
  const text = stripUrlPaths(job.redact(errorText(error)));
  if (typeof code === 'string' && PLUGIN_EXCEPTION_CODES.includes(code)) {
    return new JobFailure(
      code,
      `plugin "${job.plugin.descriptor.id}" ${operation}: ${code}: ${text}`,
      code === 'SOURCE_CHANGED' || code === 'SOURCE_ITEM_MISSING' || code === 'SOURCE_UNSUPPORTED'
        ? 'rejected'
        : 'failed',
      code === 'SOURCE_RATE_LIMITED' ? retryAfterOf(error) : null,
      isRecord(error) && typeof error.retryable === 'boolean' ? error.retryable : null,
    );
  }
  return new JobFailure('SOURCE_SYNC_FAILED', `plugin "${job.plugin.descriptor.id}" ${operation} failed: ${text}`);
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function errorCodeOf(error: unknown): string | undefined {
  return isRecord(error) && typeof error.code === 'string' ? error.code : undefined;
}
