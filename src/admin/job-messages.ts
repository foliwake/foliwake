// Safe messages of dashboard jobs, moved out of operations.ts unchanged: what a thrown error or an
// operation result may show, and a refused operation's content problems for authors. Anything not
// engine-coded is logged on the server, never shown.
import type { Diagnostic } from '../content/diagnostics.js';
import { PublishError } from '../publish/errors.js';
import { adminLog } from '../observability/admin.js';
import { type Problem, problemOf } from '../shared/problems.js';
import { StateLockedError } from '../shared/state-lock.js';
import { withoutSystemErrors } from '../shared/system-errors.js';
import { withoutPaths } from '../shared/without-paths.js';
import type { Site } from '../sites/config.js';
import { SourceError, messageForOthers } from '../sources/source-error.js';
import { ApiError } from './errors.js';
import type { Job } from './jobs.js';

// ------------------------------------------------------------- safe messages

/** Engine-coded errors whose messages are written for the operator. */
const isEngineError = (error: unknown): error is Error & { code: string } =>
  error instanceof SourceError ||
  error instanceof PublishError ||
  error instanceof StateLockedError ||
  error instanceof ApiError;

/** Result codes whose message may carry a raw store or internal error. */
const RAW_RESULT_CODES = new Set(['PUBLISH_STORE_FAILED', 'PUBLISH_INTERNAL']);

const SAFE_RESULT_MESSAGES: Record<string, string> = {
  PUBLISH_STORE_FAILED:
    'The bucket failed before the commit; nothing public changed. Check the bucket and try again (details are in ' +
    'the admin server log).',
  PUBLISH_INTERNAL:
    'The operation failed unexpectedly before the commit; nothing public changed (details are in the admin ' +
    'server log).',
};

// The lookbehind starts the blanks only where a run of them starts (a long run is not retried from each blank).
const NOTHING_CHANGED =
  /(?<!\s)\s*(?:nothing (?:was|is) changed|nothing public changed|nothing was published[^.]*)\.?/gi;

/**
 * A text of the engine as a job shows it. Of a file system error only the code and the call are shown, no file, not
 * even one of the site: where a name in it ends cannot be told. The log of the admin server has its words.
 */
export function jobText(
  text: string,
  job: Pick<Job, 'id' | 'site' | 'kind'>,
  site?: Pick<Site, 'codeRoot' | 'stateDir'> | null,
): string {
  if (withoutSystemErrors(text) !== text) {
    adminLog.warn`[admin] ${job.kind} job ${job.id} of site ${job.site}: ${text}`;
  }
  return withoutPaths(text, site);
}

/** A refused preview or publication's content diagnostics, for authors (the dashboard's path rule on their texts). */
export function contentProblems(diagnostics: readonly Diagnostic[], site: Site): Problem[] {
  return diagnostics.map((d) => {
    const problem = problemOf({
      code: d.code,
      severity: d.severity,
      file: d.file,
      line: d.line,
      message: d.message,
      fix: d.fix,
    });
    return {
      ...problem,
      message: withoutPaths(problem.message, site),
      hint: problem.hint === null ? null : withoutPaths(problem.hint, site),
      details: problem.details === null ? null : withoutPaths(problem.details, site),
    };
  });
}

/** The job code and a message safe to show for a thrown error; anything not engine-coded is logged on the server. */
export function describeError(
  error: unknown,
  job: Pick<Job, 'id' | 'site' | 'kind'>,
  site?: Pick<Site, 'codeRoot' | 'stateDir'> | null,
  { committed = false }: { committed?: boolean } = {},
): { code: string; message: string } {
  // After a commit the step did change something: an engine message's "nothing was changed" no longer holds.
  if (isEngineError(error)) {
    const message = jobText(messageForOthers(error), job, site);
    return { code: error.code, message: committed ? message.replace(NOTHING_CHANGED, '') : message };
  }
  adminLog.error`[admin] ${job.kind} job ${job.id} of site ${job.site} failed: ${error}`;
  return {
    code: 'OPERATION_FAILED',
    message: committed
      ? 'An unexpected error after the commit. Details are in the admin server log.'
      : 'The operation failed unexpectedly; nothing was published by this step. Details are in the admin server log.',
  };
}

/** A safe message for an operation result (store and internal failures are logged, not shown). */
export function resultMessage(
  result: { code?: string | null; message?: string; state: string },
  job: Pick<Job, 'id' | 'site' | 'kind'>,
  site: Site,
): string {
  const code = result.code ?? null;
  if (code && RAW_RESULT_CODES.has(code)) {
    adminLog.error`[admin] ${job.kind} job ${job.id} of site ${job.site}: ${code}: ${result.message ?? ''}`;
    return SAFE_RESULT_MESSAGES[code];
  }
  return jobText(result.message ?? result.state, job, site);
}
