// The SourceDiagnostics and failed results of a drupal session: a SourceFailure (or any other error,
// as an unexpected answer) becomes a diagnostic of the operation, with the source ID, origin and fix.
import type { MediaResult, Origin, PageResult, SourceDiagnostic } from 'foliwake/plugin-api';

import { SourceFailure } from './http.js';

export type DiagnosticExtra = { origin?: Origin | null; fix?: string | null; retryable?: boolean };

/** A diagnostic of `sourceId`. */
export function diag(
  sourceId: string,
  code: string,
  severity: 'error' | 'warning',
  operation: SourceDiagnostic['operation'],
  nativeId: string | null,
  message: string,
  extra: DiagnosticExtra = {},
): SourceDiagnostic {
  return {
    code,
    severity,
    operation,
    source: sourceId,
    nativeId,
    origin: extra.origin ?? null,
    message,
    fix: extra.fix ?? null,
    retryable: extra.retryable ?? false,
  };
}

/** Any error as a SourceFailure (an unexpected one: retryable SOURCE_UNAVAILABLE, named by its class). */
export function asFailure(error: unknown): SourceFailure {
  if (error instanceof SourceFailure) return error;
  const name = error instanceof Error ? error.name : 'error';
  return new SourceFailure('SOURCE_UNAVAILABLE', `unexpected answer from Drupal (${name})`, { retryable: true });
}

/** The failed readPage result of `failure`. */
export function pageError(
  sourceId: string,
  nativeId: string,
  failure: SourceFailure,
  origin: Origin | null = null,
): PageResult {
  const extra = { origin, fix: failure.fix, retryable: failure.retryable };
  return {
    kind: 'error',
    nativeId,
    diagnostic: diag(sourceId, failure.code, 'error', 'readPage', nativeId, failure.message, extra),
    retryable: failure.retryable,
    retryAfterMs: failure.retryAfterMs,
  };
}

/** The failed readMedia result of `failure`. */
export function mediaError(sourceId: string, nativeId: string, failure: SourceFailure): MediaResult {
  const extra = { fix: failure.fix, retryable: failure.retryable };
  return {
    kind: 'error',
    diagnostic: diag(sourceId, failure.code, 'error', 'readMedia', nativeId, failure.message, extra),
    retryable: failure.retryable,
    retryAfterMs: failure.retryAfterMs,
  };
}

/** The `missing` readPage result: the item is gone (a warning). */
export function pageMissing(sourceId: string, nativeId: string, message: string): PageResult {
  return {
    kind: 'missing',
    nativeId,
    diagnostic: diag(sourceId, 'SOURCE_ITEM_MISSING', 'warning', 'readPage', nativeId, message),
  };
}
