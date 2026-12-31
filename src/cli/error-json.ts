// What a command that does not go through core answers with --json when it ends with an error: the same object as a core
// command, `{"error": {"code", "message", "category", "retryable"}}`. The message is the text that stderr has.
import type { CoreError } from '../core/errors.js';
import { UsageError, describeError } from './describe-error.js';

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
export function refusalJson(message: string, exitCode: number | undefined): ErrorJson {
  if (exitCode === 2) return { error: { code: 'INVALID_INPUT', message, category: 'invalid', retryable: false } };
  return { error: { ...splitText(message, 'COMMAND_REFUSED'), category: 'refused', retryable: false } };
}

/** Anything else that was thrown: code and category as core has them. */
export async function errorJson(error: unknown): Promise<ErrorJson> {
  if (error instanceof UsageError) return refusalJson(error.message, 2);
  const { toCoreFailure } = await import('../core/errors.js'); // loaded here: it is not needed for `--help`
  const { coreError } = toCoreFailure(error);
  const { code, message } = splitText(describeError(error), coreError.code);
  const isKnown = coreError.code !== 'INTERNAL' || code === 'INTERNAL';
  return { error: { ...coreError, code, message, category: isKnown ? coreError.category : 'refused' } };
}
