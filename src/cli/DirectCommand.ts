// Base class of the commands that do not go through core: the server processes (`dev`, `serve`,
// `admin`, `integration serve`), which start listeners and keep running, and `init`, `preview`
// and `publish` until they move onto core. A refused command line exits 2; an engine error
// prints its text and exits 1, its stack only with --debug.
import { Command, Errors, Flags } from '@oclif/core';

import { UsageError, describeError } from './describe-error.js';
import { type StopListeners, flushTraces, stopOnSignals } from './signal-stop.js';

/** Not `logToStderr`: with --json that says nothing, and a refused script would not learn why. */
const printError = (text: string): void => void process.stderr.write(`${text}\n`);

export abstract class DirectCommand extends Command {
  static baseFlags = {
    debug: Flags.boolean({ description: 'print the underlying error, paths included, on stderr', helpGroup: 'GLOBAL' }),
  };

  static configFlag = {
    config: Flags.string({ description: 'project configuration (default: $FOLIWAKE_CONFIG, else ./foliwake.config.json in this folder)' }),
  };

  static siteFlags = {
    ...DirectCommand.configFlag,
    site: Flags.string({ description: 'site id from the project configuration (required when it lists several sites)' }),
  };

  /** Set by stopOnSignal(): settles when a signal has stopped the command (src/cli/signal-stop.ts). */
  private stopped: Promise<void> | null = null;

  /**
   * On Ctrl+C or SIGTERM: stops the listeners and waits for the work that runs, flushes the traces,
   * exits (src/cli/signal-stop.ts). Until then the command keeps running after run() returned.
   */
  protected stopOnSignal(stop: StopListeners): void {
    this.stopped = stopOnSignals({ stop, flush: flushTraces, exit: (code) => process.exit(code), warn: (line) => this.logToStderr(line) });
  }

  // A server command is done when a signal stopped it, not when its listeners started (src/cli/main.ts
  // flushes the traces of a command when it is done).
  protected async _run<T>(): Promise<T> {
    const result = await super._run<T>();
    if (this.stopped) await this.stopped;
    return result;
  }

  // Printed as they are, not wrapped by oclif: these messages name flags, paths and IDs that a wrap would break.
  protected async catch(error: Error & { exitCode?: number }): Promise<unknown> {
    if (error instanceof Errors.CLIError || error instanceof Errors.ExitError) return super.catch(error);
    if (error instanceof UsageError) {
      printError(error.message);
      return this.exit(2);
    }
    printError(`Error: ${describeError(error)}`);
    printError(process.argv.includes('--debug') ? String(error.stack ?? error) : 'Run again with --debug for details.');
    return this.exit(1);
  }
}
