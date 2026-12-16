// The words of file system errors that an answer of core leaves out (src/shared/system-errors.ts), for the operator:
// one line of the log for each, however often the answer is read.
import { log } from './logging.js';

const REMEMBERED = 200;
const written = new Set<string>();

/** Logs `text`, scrubbed by the caller for the site it is about. */
export function logHiddenError(text: string): void {
  if (written.has(text)) return;
  const [oldest] = written;
  if (written.size >= REMEMBERED && oldest !== undefined) written.delete(oldest);
  written.add(text);
  log('core').warn`an answer tells a file system error without its files; it says: ${text}`;
}
