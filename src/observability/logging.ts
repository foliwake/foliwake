// Logging of the engine (LogTape, configured only here). Code outside
// src/observability gets a logger with log('<area>') (category
// ['foliwake', '<area>']) and never imports LogTape itself
// (test/build/observability-boundary.test.js).
//
// - Every line goes to stderr: JSON Lines when stderr is not a terminal or the
//   command prints JSON (--json), the bare message on a terminal. stdout is
//   never written here.
// - Records carry the fields of the current withContext() (./context.ts) as
//   properties and are scrubbed and redacted before they are written (./sinks.ts).
// - ['foliwake', 'debug'] is the debug detail of CoreRuntime.logDetail: it may
//   hold secrets, so it has its own unscrubbed sink and must never be bound to
//   an exporting sink. Each runtime decides for itself whether it writes detail
//   (detailLog(enabled): the CLI's --debug, the admin server always); one
//   runtime turning it on never turns it on for another in the same process.
// Configuration is process-owned: the CLI configures logging once at start
// (src/cli/foliwake.js); anything that logs without that (tests, tools importing
// dist/) gets the defaults on first use. A later configureLogging() replaces the
// sinks only: the context storage is one for the process, so work suspended
// inside withContext() keeps its identifiers across it.
import { AsyncLocalStorage } from 'node:async_hooks';

import { type Logger, configureSync, getLogger } from '@logtape/logtape';

import { type LineWriter, type LogFormat, cleanSink, formatterOf, lineSink } from './sinks.js';

export type { LogFormat } from './sinks.js';

export interface LoggingOptions {
  format?: LogFormat;
  /** Where lines go (tests); default: process.stderr, looked up per line. */
  write?: LineWriter;
}

const DEBUG = ['foliwake', 'debug'];
/** LogTape's implicit-context storage: one for the process, kept by every configuration. */
const contextStorage = new AsyncLocalStorage<Record<string, unknown>>();
let configured = false;

const stderr: LineWriter = (line) => {
  process.stderr.write(line);
};

/** The default format: JSON Lines unless stderr is a terminal and the command does not print JSON. */
export function logFormat(argv: readonly string[] = process.argv, terminal: boolean = process.stderr.isTTY === true): LogFormat {
  return terminal && !argv.includes('--json') ? 'text' : 'json';
}

/** Configures the sinks; replaces earlier sinks (tests capture lines), never the context storage. */
export function configureLogging({ format = logFormat(), write = stderr }: LoggingOptions = {}): void {
  configureSync({
    reset: true,
    contextLocalStorage: contextStorage,
    sinks: { clean: cleanSink(format, write), detail: lineSink(formatterOf(format), write) },
    loggers: [
      { category: ['foliwake'], sinks: ['clean'], lowestLevel: 'info' },
      { category: DEBUG, sinks: ['detail'], parentSinks: 'override', lowestLevel: 'debug' },
      { category: ['logtape', 'meta'], sinks: ['clean'], lowestLevel: 'warning' },
    ],
  });
  configured = true;
}

/** Configures the defaults unless logging is configured already. */
export function ensureLogging(): void {
  if (!configured) configureLogging();
}

/** The logger of one area of the engine: category ['foliwake', area]. */
export function log(area: string): Logger {
  ensureLogging();
  return getLogger(['foliwake', area]);
}

/**
 * The debug-detail writer of one runtime (CoreRuntime.logDetail): with `enabled`, each detail
 * is written to ['foliwake', 'debug'] (unscrubbed: it may hold secrets); without, nothing is.
 */
export function detailLog(enabled: boolean): (detail: string) => void {
  if (!enabled) return () => {};
  ensureLogging();
  const logger = getLogger(DEBUG);
  return (detail) => logger.debug`${detail}`;
}
