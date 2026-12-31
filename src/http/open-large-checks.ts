// The checks of large files as a server process has them: one set for all of its listeners, so that one file at a time
// is checked and every listener knows what runs. Whoever opens them closes them.
import type { CoreRuntime } from '../core/runtime.js';
import { type LargeChecking, LargeChecks } from '../files/upload/large-checks.js';

const reasonOf = (error: unknown) => (error instanceof Error ? error.stack : String(error));

/** Opens the checks; why one ended without a verdict goes to the log. */
export function openLargeChecks(runtime: Pick<CoreRuntime, 'logDetail'>): LargeChecks {
  const onUnfinished = (error: unknown) => runtime.logDetail(`check of a large file not finished: ${reasonOf(error)}`);
  return new LargeChecks({ onUnfinished });
}

/** The checks a listener works with, and what it does with them when it closes. */
export interface ListenerChecks {
  largeChecks: LargeChecking;
  /** Ends the checks the listener opened itself; given ones are closed by whoever gave them. */
  close(): Promise<void>;
}

/** The given checks, or some of the listener's own. */
export function checksOfListener(
  given: LargeChecking | undefined,
  runtime: Pick<CoreRuntime, 'logDetail'>,
): ListenerChecks {
  if (given) return { largeChecks: given, close: async () => {} };
  const largeChecks = openLargeChecks(runtime);
  return { largeChecks, close: () => largeChecks.close() };
}
