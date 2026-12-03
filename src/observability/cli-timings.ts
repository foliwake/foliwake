// Phase timings of CLI commands (`--timings`, FOLIWAKE_TIMINGS=1, FOLIWAKE_TIMINGS_FILE).
//
// The timing report goes to FOLIWAKE_TIMINGS_FILE when set, else to stderr
// (one JSON line with --json, a table otherwise): stdout is never changed.
// A report that cannot be written (e.g. the file's directory is missing) is a
// stderr warning from withTimings: the command's result, error and exit
// status stay those of the command itself.
import { writeFile } from 'node:fs/promises';

import { type TimingReport, formatTimings, timingsRequested, withTimings } from './timings.js';

export async function emitTimings(report: TimingReport, json: boolean): Promise<void> {
  const file = process.env.FOLIWAKE_TIMINGS_FILE;
  if (file) await writeFile(file, `${JSON.stringify(report, null, 2)}\n`);
  else if (json) process.stderr.write(`${JSON.stringify({ timings: report })}\n`);
  else process.stderr.write(`${formatTimings(report)}\n`);
}

/**
 * Runs the command `name` (`fn`) with phase timings when its `--timings` flag
 * (`requested`) or the environment asks for them, and reports them; otherwise
 * only calls `fn`. `json`: the command prints JSON (--json).
 */
export function timedCommand<T>(name: string, { requested, json }: { requested: boolean; json: boolean }, fn: () => Promise<T>): Promise<T> {
  if (!requested && !timingsRequested()) return fn();
  return withTimings(name, fn, (report) => emitTimings(report, json));
}
