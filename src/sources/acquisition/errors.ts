// The one error type of the engine-owned Git acquisition (design §1.1
// RepositoryFailure; decisions GAC-4, GAQ-14).
//
// Every failure that leaves the acquisition (RepositoryAccess methods, the
// HTTP client, the parser, the cache, the host ledger) is an
// AcquisitionError: a documented SourceErrorCode, `retryable`, and
// `retryAfterMs` (only for SOURCE_RATE_LIMITED, else null). Messages name a
// scheme and host at most — never a path, a query, a signed URL, a header or
// a token — and an AcquisitionError never carries a `cause`.
import type { SourceErrorCode } from '../plugin-api.js';

export class AcquisitionError extends Error {
  readonly code: SourceErrorCode;
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;

  constructor(code: SourceErrorCode, message: string, options: { retryable?: boolean; retryAfterMs?: number | null } = {}) {
    super(message);
    this.name = 'RepositoryFailure';
    this.code = code;
    this.retryable = options.retryable ?? (code === 'SOURCE_UNAVAILABLE' || code === 'SOURCE_RATE_LIMITED');
    this.retryAfterMs = code === 'SOURCE_RATE_LIMITED' ? Math.max(0, Math.ceil(options.retryAfterMs ?? 0)) : null;
  }
}

export const fail = (code: SourceErrorCode, message: string, options: { retryable?: boolean; retryAfterMs?: number | null } = {}): AcquisitionError => new AcquisitionError(code, message, options);

export const isAcquisitionError = (error: unknown): error is AcquisitionError => error instanceof AcquisitionError;

/** Cancellation is reported as SOURCE_CANCELLED (never as a network error). */
export const cancelled = (): AcquisitionError => fail('SOURCE_CANCELLED', 'the operation was cancelled', { retryable: false });

/** The deadline of the operation passed. */
export const deadlinePassed = (): AcquisitionError => fail('SOURCE_LIMIT_EXCEEDED', 'the operation reached its time limit', { retryable: true });

/**
 * Any other exception (an engine bug, a library error) as a typed failure
 * that names nothing but `what`. Used at every boundary so that no raw
 * library error escapes the acquisition.
 */
export function asAcquisitionError(error: unknown, what: string, signal?: AbortSignal): AcquisitionError {
  if (error instanceof AcquisitionError) return error;
  if (signal?.aborted) return cancelled();
  return fail('SOURCE_UNAVAILABLE', `${what} failed (internal error)`, { retryable: true });
}
