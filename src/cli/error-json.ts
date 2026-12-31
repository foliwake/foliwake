// What a command that does not go through core answers with --json when it ends with an error: the same object as a
// core command, `{"error": {"code", "message", "category", "retryable"}}`. Its message names no path of this computer;
// stderr has the full text.
import type { CoreError } from '../core/errors.js';
import { withoutPaths } from '../shared/without-paths.js';
import { UsageError } from './describe-error.js';

export interface ErrorJson {
  error: CoreError;
}

const CODED_TEXT = /^([A-Z][A-Z0-9_]+): ([^]*)$/;

/** A text that begins with its stable code, in two; else `code` and the whole text. */
function splitText(text: string, code: string): { code: string; message: string } {
  const [, own, message] = CODED_TEXT.exec(text) ?? [];
  return own === undefined || message === undefined ? { code, message: text } : { code: own, message };
}

/** What oclif or the command itself refused. Exit status 2: the command line is wrong. */
export function refusalJson(text: string, exitCode: number | undefined): ErrorJson {
  const message = withoutPaths(text);
  if (exitCode === 2) return { error: { code: 'INVALID_INPUT', message, category: 'invalid', retryable: false } };
  return { error: { ...splitText(message, 'COMMAND_REFUSED'), category: 'refused', retryable: false } };
}

/** Anything else that was thrown, as core tells it. */
export async function errorJson(error: unknown): Promise<ErrorJson> {
  if (error instanceof UsageError) return refusalJson(error.message, 2);
  const { toCoreFailure } = await import('../core/errors.js'); // loaded here: it is not needed for `--help`
  return { error: toCoreFailure(error).coreError };
}
