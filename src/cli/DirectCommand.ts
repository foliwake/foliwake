// Base class of the commands that do not go through core: the server processes (`dev`, `serve`,
// `admin`, `integration serve`), which start listeners and keep running, and `init`, `preview`
// and `publish` until they move onto core. A refused command line exits 2; an engine error
// prints its text and exits 1, its stack only with --debug. With --json stdout has the error as an object.
import { Command, Errors, Flags } from '@oclif/core';

import { UsageError, describeError } from './describe-error.js';
import { type ErrorJson, errorJson, refusalJson } from './error-json.js';
import { type StopListeners, flushTraces, stopOnSignals } from './signal-stop.js';

/** Not `logToStderr`: with --json that says nothing, and a refused script would not learn why. */
const printError = (text: string): void => void process.stderr.write(`${text}\n`);

/** The arguments before `--`: after it oclif takes nothing for an option. */
function optionsPart(argv: readonly string[]): readonly string[] {
  const end = argv.indexOf('--');
  return end === -1 ? argv : argv.slice(0, end);
}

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

  /** Also for `preview` and `publish`, whose --json is a flag of their own that oclif does not know as such. */
  private answersJson(): boolean {
    return this.jsonEnabled() || ('json' in (this.ctor.flags ?? {}) && optionsPart(this.argv).includes('--json'));
  }

  /** The answer for an error that is not oclif's. */
  private failure: ErrorJson | null = null;

  protected override toErrorJson(error: unknown): unknown {
    if (this.failure !== null) return this.failure;
    if (!(error instanceof Errors.CLIError) || error instanceof Errors.ExitError) return super.toErrorJson(error);
    return refusalJson(error.message, error.oclif.exit);
  }

  /** oclif's own refusal with --json: it would exit 1 and say nothing on stderr, or not answer in JSON at all. */
  private tellRefusal(error: Errors.CLIError): void {
    if (error instanceof Errors.ExitError || !this.answersJson()) return;
    if (!this.jsonEnabled()) return this.logJson(this.toErrorJson(error)); // the text comes from oclif
    process.exitCode ??= error.oclif.exit ?? 1;
    printError(`Error: ${error.message}`);
  }

  // Printed as they are, not wrapped by oclif: these messages name flags, paths and IDs that a wrap would break.
  protected async catch(error: Error & { exitCode?: number }): Promise<unknown> {
    if (error instanceof Errors.CLIError) this.tellRefusal(error);
    if (error instanceof Errors.CLIError || error instanceof Errors.ExitError) return super.catch(error);
    if (this.answersJson()) {
      this.failure = await errorJson(error);
      this.logJson(this.toErrorJson(error));
    }
    if (error instanceof UsageError) {
      printError(error.message);
      return this.exit(2);
    }
    printError(`Error: ${describeError(error)}`);
    printError(process.argv.includes('--debug') ? String(error.stack ?? error) : 'Run again with --debug for details.');
    return this.exit(1);
  }
}
