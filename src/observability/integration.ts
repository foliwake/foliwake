// Observability of editor-integration commands: their context, their opt-in
// timings and the integration's log category.
//
// Every command runs, failure handling included, in withContext({ command,
// connection }) with its site's private values. With a timings
// directory (WorkerOptions.timingsDir, or FOLIWAKE_INTEGRATION_TIMINGS_DIR read
// per command so the environment can switch it on and off), each command
// writes one `foliwake-timings/1` report (./timings.ts) to
// `<dir>/<ms>-<kind>-<command>.json`. Reports hold phase names, numbers and
// the command/connection IDs and engine revision only; a report that cannot be
// written is a warning, never a command failure.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { SitePrivateValues } from '../core/runtime.js';
import { engineRevision } from '../shared/revision.js';
import { withContext } from './context.js';
import { log } from './logging.js';
import { withTimings } from './timings.js';
import { traceEntry } from './traces.js';

/** The integration's log (category ['foliwake', 'integration']). */
export const integrationLog = log('integration');

/** The timings directory of one command: `option` when given (null: off), else the environment's. */
export function integrationTimingsDir(option: string | null | undefined, env: NodeJS.ProcessEnv = process.env): string | null {
  if (option !== undefined) return option;
  return env.FOLIWAKE_INTEGRATION_TIMINGS_DIR || null;
}

/**
 * Runs `fn` (one command's whole run, its failure handling included) in the command's context:
 * what it logs carries the command and connection and never the site's private values. When traces
 * are exported, it is the root `foliwake.integration.<kind>` of its own trace.
 */
export function inCommandContext<T>({ commandId, connection, kind, privateValues }: { commandId: string; connection: string; kind: string; privateValues: SitePrivateValues }, fn: () => Promise<T>): Promise<T> {
  return traceEntry(`integration.${kind}`, () => withContext({ command: commandId, connection }, fn, privateValues));
}

/**
 * Runs `fn` (one command's work) with a timing recorder when `dir` is set; otherwise only calls
 * it. `queuedMs`: from the command's submission to this claim (reported separately; a re-claimed
 * command counts from its submission). Never changes `fn`'s outcome.
 */
export async function timedIntegrationCommand(
  { dir, kind, commandId, connection, queuedMs, now, warn }: { dir: string | null; kind: string; commandId: string; connection: string; queuedMs: number; now: number; warn: (line: string) => void },
  fn: () => Promise<void>,
): Promise<void> {
  if (!dir) return fn();
  const file = path.join(dir, `${now}-${kind}-${commandId.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
  return withTimings(
    `integration.${kind}`,
    fn,
    (report) => writeFile(file, `${JSON.stringify(report, null, 2)}\n`),
    () => warn(`[integration] warning: the timing report of command ${commandId} could not be written; the command is unaffected`),
    { labels: { command: commandId, connection, engine: engineRevision() }, queuedMs },
  );
}
