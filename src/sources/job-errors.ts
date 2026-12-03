// How a sync job fails, and which error it reports.
//
// The reported error is the FIRST real one. A page error (for example a Markdown file without a
// front-matter `id`) is recorded and the other pages are still read, so every problem of the
// attempt is listed; the job is rejected at the end with the first problem's code, naming every problem and its file. An
// error raised AFTER such a problem (an interrupted folder, a follow-up I/O error) is listed too,
// but never replaces it (a real case: the author saw
// `ENOENT … mkdtemp …/scratch/readPage-…` instead of the missing id).
import type { SourceDiagnostic } from './plugin-api.js';

export type FailureStatus = 'rejected' | 'failed' | 'cancelled';

export class JobFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: FailureStatus = 'failed',
    readonly retryAfterMs: number | null = null,
    /** As reported by a plugin exception (`error.retryable`), else unknown. */
    readonly retryable: boolean | null = null,
  ) {
    super(message);
  }
}

/** Where a diagnostic points, for a message: its file (and line), else its item. */
function placeOf(d: SourceDiagnostic): string {
  const o = d.origin;
  if (o?.kind === 'file') return o.line > 0 ? `${o.file}:${o.line}` : o.file;
  if (o?.kind === 'element') return `${o.document} ${o.element}`;
  return d.nativeId === null ? '' : `item ${d.nativeId}`;
}

/**
 * The rejection of an attempt whose diagnostics hold errors (null: none). Its code is the first error's;
 * its message names every error (never "and N more"): the attempt's diagnostics hold each one in full,
 * and the sync result's caller adds whether the new changes were accepted.
 */
export function rejectionOf(diagnostics: readonly SourceDiagnostic[]): JobFailure | null {
  const errors = diagnostics.filter((d) => d.severity === 'error');
  const [first] = errors;
  if (!first) return null;
  const one = (d: SourceDiagnostic): string => {
    const place = placeOf(d);
    return `${place ? `${place}: ` : ''}${d.message}`;
  };
  const message = errors.length === 1 ? one(first) : `${errors.length} problems: ${errors.map((d) => `${one(d).replace(/\.$/, '')}`).join('; ')}`;
  return new JobFailure(first.code, message, 'rejected');
}

/**
 * The failure an attempt reports for `failure`, raised while `diagnostics` were collected: a
 * failure that follows a recorded error is listed (`secondary`), the first error is reported.
 * A cancellation, a rate limit or an exhausted limit stays what it is (the author must know).
 */
export function firstRealFailure(failure: JobFailure, diagnostics: readonly SourceDiagnostic[]): { failure: JobFailure; secondary: JobFailure | null } {
  if (failure.status === 'cancelled' || failure.code === 'SOURCE_RATE_LIMITED' || failure.code === 'SOURCE_LIMIT_EXCEEDED') return { failure, secondary: null };
  const rejection = rejectionOf(diagnostics);
  if (rejection === null || rejection.code === failure.code) return { failure, secondary: null };
  return { failure: rejection, secondary: failure };
}

/** True for a missing job folder (`mkdtemp` under a removed tmp-<sequence>-… directory). */
export const isMissingFolder = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === 'ENOENT';
