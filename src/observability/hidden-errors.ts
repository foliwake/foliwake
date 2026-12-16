// File system errors as a text that leaves the server tells them (src/shared/system-errors.ts), and their own words for
// the operator: one line of the log for each, however often the answer is read. Only for texts that are messages. A
// title or a name that reads like such an error is content, and stays.
import { withoutSystemErrors } from '../shared/system-errors.js';
import { log } from './logging.js';

const REMEMBERED = 200;
const written = new Set<string>();

/** Logs `text`, scrubbed by the caller for the site it is about, or else by the log. */
function logHiddenError(text: string): void {
  if (written.has(text)) return;
  const [oldest] = written;
  if (written.size >= REMEMBERED && oldest !== undefined) written.delete(oldest);
  written.add(text);
  log('errors').warn`a file system error is told without its files; it says: ${text}`;
}

/**
 * A message for others; `scrub`: the site's private values out of what is told and of the line of the log. `about`: the
 * work it belongs to, for the log only, so that the same error of two jobs is two lines.
 */
export function toldMessage(text: string, scrub: (text: string) => string = (same) => same, about?: string): string {
  const told = withoutSystemErrors(text);
  if (told !== text) logHiddenError(about === undefined ? scrub(text) : `${about}: ${scrub(text)}`);
  return scrub(told);
}

/** The words of a caught error as a part of a message for others. */
export function toldError(error: unknown): string {
  const hasMessage = error !== null && typeof error === 'object' && 'message' in error && error.message !== undefined;
  return toldMessage(String(hasMessage ? error.message : error));
}
