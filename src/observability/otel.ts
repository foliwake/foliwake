// OpenTelemetry of the engine: the one module that sets it up. Imported only by ./export.ts, and
// only dynamically, when OTEL_EXPORTER_OTLP_ENDPOINT is set; otherwise no OpenTelemetry package is
// loaded.
//
// Deliberately small: a BasicTracerProvider with a batch processor and the OTLP/HTTP exporter, the
// resource set here and nowhere else (service name and version, deployment environment: no host,
// process, path or command line), every root sampled (entries sample themselves: ./span-layer.ts).
// No automatic instrumentation of HTTP, fetch or the store: it would record signed URLs, SigV4
// headers and plugin tokens. Nothing is registered globally except the diagnostics logger, which
// turns the SDK's own problems (an unreachable collector) into rate-limited warnings.
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';

import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { DiagLogLevel, type DiagLogger, diag } from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { AlwaysOnSampler, BasicTracerProvider, BatchSpanProcessor, type SpanExporter } from '@opentelemetry/sdk-trace-base';

import { EXPORT_TIMEOUT_MS, type TraceSettings } from './export.js';
import { log } from './logging.js';
import { spanLayer } from './span-layer.js';
import type { SpanLayer } from './traces.js';

// The resource's attribute names, as the OpenTelemetry semantic conventions define them
// (ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION and the incubating ATTR_DEPLOYMENT_ENVIRONMENT_NAME of
// @opentelemetry/semantic-conventions). Written out here rather than declared as a dependency of
// the engine for three names (the SDK still installs that package for itself).
const ATTR_SERVICE_NAME = 'service.name';
const ATTR_SERVICE_VERSION = 'service.version';
const ATTR_DEPLOYMENT_ENVIRONMENT_NAME = 'deployment.environment.name';

/** At most one warning about the SDK's problems per this many milliseconds. */
const WARN_EVERY_MS = 60_000;

export interface Tracing {
  layer: SpanLayer;
  /** Exports what is pending, then stops the provider. */
  shutdown(): Promise<void>;
  /** Ends every connection of the exporter at once, also a request still running (the deadline of the end). */
  abort(): void;
}

/**
 * The SDK's diagnostics as warnings of ['foliwake', 'traces']: a fixed text (a diagnostic may name
 * the collector's address or quote its answer), at most one per WARN_EVERY_MS.
 */
function diagnostics(): DiagLogger {
  const logger = log('traces');
  let last = -Infinity;
  const warn = (): void => {
    const now = Date.now();
    if (now - last < WARN_EVERY_MS) return;
    last = now;
    logger.warn('Traces could not be exported (the collector refused them or is not reachable); the work is unaffected.');
  };
  const quiet = (): void => {};
  return { error: warn, warn, info: quiet, debug: quiet, verbose: quiet };
}

/** Starts tracing: the provider, its exporter (`exporter`, else OTLP/HTTP from the environment), the span layer. */
export function startTracing(settings: TraceSettings, exporter: SpanExporter | null): Tracing {
  const manager = new AsyncLocalStorageContextManager();
  manager.enable();
  const resource = resourceFromAttributes({
    [ATTR_SERVICE_NAME]: settings.serviceName,
    ...(settings.serviceVersion ? { [ATTR_SERVICE_VERSION]: settings.serviceVersion } : {}),
    ...(settings.environment ? { [ATTR_DEPLOYMENT_ENVIRONMENT_NAME]: settings.environment } : {}),
  });
  // The exporter's own timeout only notices a silent connection, not a collector that answers slowly,
  // so the exporter uses agents of its own, which abort() destroys at the end's deadline (./export.ts).
  const agents: HttpAgent[] = [];
  const agentFor = (protocol: string): HttpAgent => {
    const agent = protocol === 'https:' ? new HttpsAgent({ keepAlive: true }) : new HttpAgent({ keepAlive: true });
    agents.push(agent);
    return agent;
  };
  const otlp = exporter ?? new OTLPTraceExporter({ timeoutMillis: EXPORT_TIMEOUT_MS, httpAgentOptions: agentFor });
  const processor = new BatchSpanProcessor(otlp, { exportTimeoutMillis: EXPORT_TIMEOUT_MS });
  const provider = new BasicTracerProvider({ resource, sampler: new AlwaysOnSampler(), spanProcessors: [processor] });
  diag.setLogger(diagnostics(), DiagLogLevel.WARN);
  const layer = spanLayer(provider.getTracer('foliwake', settings.serviceVersion ?? undefined), manager, { maxSpans: settings.maxSpans, storeSpans: settings.storeSpans, originRatio: settings.originRatio, random: Math.random });
  return {
    layer,
    abort() {
      for (const agent of agents) agent.destroy();
    },
    // Flushes what is pending, then stops the provider (also after a failed flush).
    async shutdown() {
      try {
        await provider.forceFlush();
      } finally {
        try {
          await provider.shutdown();
        } finally {
          manager.disable();
          diag.disable();
        }
      }
    },
  };
}
