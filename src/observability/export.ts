// Export of traces to a collector over OTLP/HTTP. Without OTEL_EXPORTER_OTLP_ENDPOINT nothing is
// loaded and nothing leaves the process: this module imports no OpenTelemetry package itself; it
// loads ./otel.ts (which does) only when the export is asked for.
//
// One export per process. A CLI command line and a server each run inside withTraceExport()
// (src/cli/main.ts): spans are batched while the work runs and flushed when it ends (a server's
// work ends at SIGINT/SIGTERM), within FLUSH_TIMEOUT_MS. A flush that fails or takes longer is a
// warning on stderr; the command's output, result and exit status never depend on it.
import type { SpanExporter } from '@opentelemetry/sdk-trace-base';

import { engineRevision } from '../shared/revision.js';
import { ID_FORM } from './attributes.js';
import { log } from './logging.js';
import { SAFE_LABEL } from './timings.js';
import { setSpanLayer } from './traces.js';

/** How long the end of a command or server waits for its spans to be delivered. */
export const FLUSH_TIMEOUT_MS = 4000;
/**
 * How long one export request may take (the exporter's own timeout, which aborts the request, and the
 * batch processor's): within FLUSH_TIMEOUT_MS, so no request outlives the end of a command.
 */
export const EXPORT_TIMEOUT_MS = 3000;
/** Spans of one trace at most (the root counts the phases beyond as foliwake.spans.dropped). */
export const MAX_SPANS_PER_TRACE = 1000;

export interface TraceSettings {
  serviceName: string;
  serviceVersion: string | null;
  environment: string | null;
  maxSpans: number;
  storeSpans: boolean;
  originRatio: number;
}

/** A configured export. */
export interface Exporter {
  /** Flushes and stops the export within FLUSH_TIMEOUT_MS; never throws (a failure is a warning). Once: later calls share the first. */
  shutdown(): Promise<void>;
}

export interface ExportOptions {
  /** The exporter instead of OTLP/HTTP (tests: an in-memory exporter). Called only when the export is configured. */
  createExporter?: () => SpanExporter;
}

const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** The share of origin requests to trace: FOLIWAKE_TRACE_ORIGIN_RATIO (0 to 1), default 0. */
function originRatio(env: NodeJS.ProcessEnv): number {
  const raw = env.FOLIWAKE_TRACE_ORIGIN_RATIO;
  if (raw === undefined || raw === '') return 0;
  const ratio = Number(raw);
  if (Number.isFinite(ratio) && ratio >= 0 && ratio <= 1) return ratio;
  log('traces').warn('FOLIWAKE_TRACE_ORIGIN_RATIO is not a number from 0 to 1; origin requests are not traced.');
  return 0;
}

/** The trace settings of `env`, or null when it asks for no export. */
export function traceSettings(env: NodeJS.ProcessEnv = process.env): TraceSettings | null {
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (typeof endpoint !== 'string' || endpoint === '' || env.OTEL_SDK_DISABLED === 'true') return null;
  const name = env.OTEL_SERVICE_NAME;
  const environment = env.FOLIWAKE_ENVIRONMENT;
  return {
    serviceName: typeof name === 'string' && SERVICE_NAME.test(name) ? name : 'foliwake',
    serviceVersion: engineRevision(env),
    environment: typeof environment === 'string' && ID_FORM.test(environment) ? environment : null,
    maxSpans: MAX_SPANS_PER_TRACE,
    storeSpans: env.FOLIWAKE_TRACE_STORE_REQUESTS === '1',
    originRatio: originRatio(env),
  };
}

let active: Exporter | null = null;

/** A one-line warning with the error's code only (never a message, URL or path). */
function warnExport(what: string, error: unknown): void {
  const code = typeof (error as { code?: unknown })?.code === 'string' && SAFE_LABEL.test((error as { code: string }).code) ? (error as { code: string }).code : 'error';
  log('traces').warn(`Traces ${what} (${code}); the work and its result are unaffected.`);
}

/**
 * Stops the export: flushes and shuts it down, waiting at most FLUSH_TIMEOUT_MS by the clock; then (in
 * time or not) ends every connection of the exporter, so no request or socket outlives the end.
 */
async function stop({ shutdown, abort }: { shutdown: () => Promise<void>; abort: () => void }): Promise<void> {
  setSpanLayer(null);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    // Referenced: the end of a command waits for it (cleared as soon as the shutdown is done).
    timer = setTimeout(() => resolve('timeout'), FLUSH_TIMEOUT_MS);
  });
  try {
    const outcome = await Promise.race([shutdown().then(() => 'done' as const), timeout]);
    if (outcome === 'timeout') log('traces').warn(`Traces were not delivered within ${FLUSH_TIMEOUT_MS / 1000} s; the work and its result are unaffected.`);
  } catch (error) {
    warnExport('could not be flushed', error);
  } finally {
    clearTimeout(timer);
    abort();
  }
}

/**
 * The export of this environment: null (none, nothing loaded) unless OTEL_EXPORTER_OTLP_ENDPOINT
 * is set; the process's export when one is configured already.
 */
export async function configureExport(env: NodeJS.ProcessEnv = process.env, { createExporter }: ExportOptions = {}): Promise<Exporter | null> {
  if (active) return active;
  const settings = traceSettings(env);
  if (!settings) return null;
  try {
    const { startTracing } = await import('./otel.js');
    const tracing = startTracing(settings, createExporter ? createExporter() : null);
    setSpanLayer(tracing.layer);
    let stopping: Promise<void> | null = null;
    const exporter: Exporter = {
      shutdown() {
        if (active === exporter) active = null;
        stopping ??= stop(tracing);
        return stopping;
      },
    };
    active = exporter;
    return exporter;
  } catch (error) {
    warnExport('are off: the export could not be started', error);
    return null;
  }
}

/** Flushes and stops the export of this process, if one is configured (a server stopped by a signal). Never throws. */
export async function stopExport(): Promise<void> {
  await active?.shutdown();
}

/** Runs `fn` (a command line, a server until it stops) with the export of `env`, flushed and stopped when it settles. */
export async function withTraceExport<T>(fn: () => Promise<T>, env: NodeJS.ProcessEnv = process.env): Promise<T> {
  const exporter = await configureExport(env);
  try {
    return await fn();
  } finally {
    await exporter?.shutdown();
  }
}
