// What `preview` and `publish` share until they move onto core: their flags, the checks
// of their command line, and the call of the old runner (src/cli/commands.ts).
import { Flags } from '@oclif/core';

import type { CommandName, CommandOptions } from './commands.js';
import { UsageError } from './describe-error.js';

export const contentFlags = {
  content: Flags.string({ description: "this folder instead of the site's content sources; refused when they need the page ledger" }),
  'use-selected': Flags.string({ helpValue: 'source-id,…', description: 'publish/preview the previously accepted snapshot of these sources although their latest sync was not accepted' }),
};

export const collectionFlag = (description: string) => ({
  collection: Flags.string({ multiple: true, helpValue: 'name', description }),
});

export const waitFlags = {
  wait: Flags.boolean({ description: "wait (bounded, see --wait-timeout) for the cache refresh; if it is still pending then, that is reported: exit 0 once the change is committed (only this operation's refresh is awaited); the pending refreshes stay recorded for `operation recover`" }),
  'wait-timeout': Flags.string({ helpValue: 'seconds', description: 'limit of --wait in seconds (default: settle delay + 30 s)' }),
};

export const outputFlags = {
  json: Flags.boolean({ description: 'machine-readable output' }),
  verbose: Flags.boolean({ description: "also print codes and the engine's technical text of each problem (for support)" }),
};

export const timingsFlag = {
  timings: Flags.boolean({ description: 'report phase timings, request counts and transferred bytes on stderr (one JSON line with --json; never URLs, keys or content); also FOLIWAKE_TIMINGS=1 or FOLIWAKE_TIMINGS_FILE=<file>' }),
};

/** Checks what oclif's flag types cannot, then runs the command; sets the exit status. */
export async function runContentCommand(name: CommandName, args: string[], flags: Record<string, unknown>): Promise<void> {
  const options: CommandOptions = {};
  for (const [key, value] of Object.entries(flags)) if (value !== undefined && key !== 'debug') Object.assign(options, { [key]: value });
  if (options['wait-timeout'] !== undefined) {
    const seconds = Number(options['wait-timeout']);
    if (!Number.isFinite(seconds) || seconds <= 0) throw new UsageError(`Invalid --wait-timeout "${options['wait-timeout']}": give a number of seconds greater than 0.`);
    if (!options.wait) throw new UsageError('--wait-timeout applies with --wait.');
  }
  // Loaded here: oclif imports every command file, also for `--help`.
  const { runCommand } = await import('./commands.js');
  process.exitCode = await runCommand({ name, args, options });
}
