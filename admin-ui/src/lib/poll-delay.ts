// The pauses of a poll (use-polling.ts). Pure: test/admin-ui/storage-move-run-model.test.js runs it in node.

/** The longest pause between reads of a poll after failures in a row. */
export const MAX_BACKOFF_MS = 60_000;

/** The pause before a poll's next read: `delay`, doubled for each failure in a row, at most a minute. */
export function pollDelay(delay: number, failures: number): number {
  return Math.min(MAX_BACKOFF_MS, delay * 2 ** Math.min(failures, 16));
}
