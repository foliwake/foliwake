// The link from an operation to its trace (docs/operations/observability.md, "From an operation to
// its trace"). A core operation and a dashboard job record the ID of the trace their root span belongs
// to, only while traces are exported (./export.ts): without the export there is no span, so nothing is
// recorded. The address of a trace is built when a record is read, from the installation's template
// FOLIWAKE_TRACE_URL_TEMPLATE (e.g. http://127.0.0.1:16686/trace/{traceId} for Jaeger); without one
// the trace is its ID only. A trace ID is an identifier: it never leaves through a public response.
import { log } from './logging.js';
import { traceIds } from './traces.js';

/** The variable of the trace URL template. */
export const TRACE_URL_TEMPLATE_ENV = 'FOLIWAKE_TRACE_URL_TEMPLATE';

const PLACEHOLDER = '{traceId}';
/** A W3C trace ID: 32 lowercase hexadecimal digits, not all zero. */
const TRACE_ID = /^(?!0{32}$)[0-9a-f]{32}$/;

/** A trace as an operation or a dashboard job shows it: its ID, and its address when a template is set. */
export interface TraceLink {
  id: string;
  url?: string;
}

/** True when `value` has the form of a trace ID. */
export function isTraceId(value: unknown): value is string {
  return typeof value === 'string' && TRACE_ID.test(value);
}

/**
 * The ID of the trace the active span belongs to: inside an entry (a CLI command, an operation the
 * executor runs, a dashboard job), the trace of its root span. Null when traces are not exported or
 * no span is active.
 */
export function activeTraceId(): string | null {
  const id = traceIds()?.trace_id;
  return isTraceId(id) ? id : null;
}

/**
 * Passes the active trace ID to `record` (which stores it with an operation or a job), when there is
 * one. A record that fails is a warning: observability never changes the work's outcome.
 */
export function recordActiveTrace(record: (traceId: string) => void): void {
  const id = activeTraceId();
  if (id === null) return;
  try {
    record(id);
  } catch {
    log('traces').warn('The trace ID of this work could not be recorded; the work is unaffected.');
  }
}

/**
 * Why `template` is no usable trace URL template, or null when it is one: an http or https URL with
 * `{traceId}` exactly once (outside its host) and no other placeholder, no space, user name or password.
 */
export function traceUrlTemplateProblem(template: string): string | null {
  const parts = template.split(PLACEHOLDER);
  if (parts.length !== 2) return `it must hold ${PLACEHOLDER} exactly once`;
  if (/[{}]/.test(parts.join(''))) return `${PLACEHOLDER} must be its only placeholder`;
  if (/\s/.test(template)) return 'it must not hold spaces';
  let one: URL;
  let other: URL;
  try {
    one = new URL(parts.join('1'.repeat(32)));
    other = new URL(parts.join('f'.repeat(32)));
  } catch {
    return 'it is not a URL';
  }
  if (one.protocol !== 'http:' && one.protocol !== 'https:') return 'it must be an http or https URL';
  if (one.username !== '' || one.password !== '') return 'it must not hold a user name or password';
  if (one.origin !== other.origin) return `${PLACEHOLDER} must not be part of its host`;
  return null;
}

/** The template value last warned about, so an invalid one gives one warning, not one per read. */
let warnedAbout: string | null = null;

/**
 * The trace URL template of `env` (FOLIWAKE_TRACE_URL_TEMPLATE), or null when it is not set or not
 * valid. An invalid one is a warning (once per value; the value is not printed) and is not used.
 */
export function traceUrlTemplate(env: NodeJS.ProcessEnv = process.env): string | null {
  const template = env[TRACE_URL_TEMPLATE_ENV];
  if (template === undefined || template === '') return null;
  const problem = traceUrlTemplateProblem(template);
  if (problem === null) return template;
  if (warnedAbout !== template) {
    warnedAbout = template;
    log('traces').warn(`${TRACE_URL_TEMPLATE_ENV} is not used: ${problem}. Traces are shown by their ID only.`);
  }
  return null;
}

/**
 * The trace link of a recorded trace ID: its ID, with its address when `env` has a valid template.
 * Null when nothing (or nothing of a trace ID's form) was recorded.
 */
export function traceLink(traceId: unknown, env: NodeJS.ProcessEnv = process.env): TraceLink | null {
  if (!isTraceId(traceId)) return null;
  const template = traceUrlTemplate(env);
  return template === null ? { id: traceId } : { id: traceId, url: template.replace(PLACEHOLDER, traceId) };
}
