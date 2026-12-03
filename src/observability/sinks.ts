// The log sinks and formats. Everything leaves the process as one line on
// stderr, written synchronously (no buffering: a short CLI run in a pipe needs
// no flush): JSON Lines for machines, the bare message for a person.
//
// Before a record of the `foliwake` categories is written, two layers clean it:
// 1. the site scrubber of the current context (./scope.ts): the site's bucket,
//    storage address, keys and folders, and every absolute path, in the message
//    and in every property (also inside errors);
// 2. LogTape redaction: properties whose names look secret are dropped
//    (redactByField's defaults) and the formatted line is masked for patterns of
//    secrets (JWTs, AWS key IDs, bearer tokens, signed URL parameters).
// A record written while a span is active carries its trace_id and span_id (./traces.ts), so a
// line in the log leads to its trace and back.
// The debug-detail category (logDetail) is written unscrubbed: by contract it
// may hold secrets and is only for whoever runs this process (`--debug`).
import type { LogRecord, Sink, TextFormatter } from '@logtape/logtape';
import { JWT_PATTERN, type RedactionPattern, redactByField, redactByPattern } from '@logtape/redaction';

import type { Scrub } from '../core/scrub.js';
import { contextFields, currentScrub, valuesWithheld } from './scope.js';
import { traceIds } from './traces.js';

export type LogFormat = 'json' | 'text';
export type LineWriter = (line: string) => void;

const MAX_DEPTH = 6;
const REDACTED = '[REDACTED]';

/** Secret-shaped text, masked in every formatted line (the second layer). */
export const SECRET_PATTERNS: readonly RedactionPattern[] = [
  JWT_PATTERN,
  { pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replacement: REDACTED },
  { pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, replacement: (_match: string, scheme: string) => `${scheme} ${REDACTED}` },
  { pattern: /([?&](?:x-amz-signature|x-amz-credential|x-amz-security-token|signature|token|access_token|key|secret)=)[^&\s"']+/gi, replacement: (_match: string, name: string) => `${name}${REDACTED}` },
];

const isErrorLike = (value: unknown): value is { name?: unknown; message?: unknown; stack?: unknown; code?: unknown } =>
  value instanceof Error || (value !== null && typeof value === 'object' && typeof (value as { stack?: unknown }).stack === 'string');

/** A scrubbed, plain copy of `value`: strings scrubbed, errors as { name, message, stack, code }. */
function scrubValue(value: unknown, scrub: Scrub, depth = 0): unknown {
  if (typeof value === 'string') return scrub(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '[nested]';
  if (isErrorLike(value)) {
    const error: Record<string, unknown> = { name: scrub(String(value.name ?? 'Error')), message: scrub(String(value.message ?? '')) };
    if (typeof value.stack === 'string') error.stack = scrub(value.stack);
    if (typeof value.code === 'string') error.code = scrub(value.code);
    return error;
  }
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, scrub, depth + 1));
  // Keys are scrubbed too: a diagnostic map may be keyed by a bucket or a path.
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [scrub(key), scrubValue(item, scrub, depth + 1)]));
}

const WITHHELD = '<withheld>';
const WITHHELD_MESSAGE = '<withheld message>';

/**
 * A record whose site values are unreadable (./scope.ts). Only text that cannot carry runtime
 * data is kept: the literal parts of a tagged-template call (`` log.warn`text ${value}` ``) with
 * every value withheld; a message given as a string (it may have been built from values) is
 * replaced as a whole. Of the properties only the context's identifiers remain, as withContext()
 * validated them; record properties of the same names are not trusted (a caller's own
 * properties override the context's in the record).
 */
const withheld = (record: LogRecord): LogRecord => ({
  ...record,
  message: typeof record.rawMessage === 'string' ? [WITHHELD_MESSAGE] : record.message.map((part, i) => (i % 2 === 0 ? part : WITHHELD)),
  properties: { ...contextFields() },
});

/** Wraps `sink` so that every record is cleaned by the current context's scrubber first. */
export function scrubbing(sink: Sink): Sink {
  return (record: LogRecord) => {
    const scrub = currentScrub();
    const source = valuesWithheld() ? withheld(record) : record;
    sink({ ...source, message: source.message.map((part) => scrubValue(part, scrub)), properties: scrubValue(source.properties, scrub) as Record<string, unknown> });
  };
}

/** Adds the active span's trace_id and span_id (hexadecimal IDs only) to each record's properties. */
export function withTraceIds(sink: Sink): Sink {
  return (record: LogRecord) => {
    const ids = traceIds();
    sink(ids ? { ...record, properties: { ...record.properties, ...ids } } : record);
  };
}

/** A message value as text: strings as they are, errors as their stack. */
function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (isErrorLike(value)) return typeof value.stack === 'string' ? value.stack : `${String(value.name ?? 'Error')}: ${String(value.message ?? '')}`;
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

const render = (record: LogRecord): string => record.message.map(textOf).join('');

/** Properties as JSON: errors as { name, message, stack }, a cycle as "[cycle]". */
function jsonProperties(properties: Record<string, unknown>): Record<string, unknown> {
  const seen = new WeakSet<object>();
  const plain = (value: unknown): unknown => {
    if (value === null || typeof value !== 'object') return typeof value === 'bigint' ? String(value) : value;
    if (seen.has(value)) return '[cycle]';
    seen.add(value);
    if (isErrorLike(value)) return { name: String(value.name ?? 'Error'), message: String(value.message ?? ''), ...(typeof value.stack === 'string' ? { stack: value.stack } : {}) };
    if (Array.isArray(value)) return value.map(plain);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]));
  };
  return plain(properties) as Record<string, unknown>;
}

const jsonLine: TextFormatter = (record) =>
  `${JSON.stringify({ '@timestamp': new Date(record.timestamp).toISOString(), level: record.level, logger: record.category.join('.'), message: render(record), properties: jsonProperties(record.properties) })}\n`;

const textLine: TextFormatter = (record) => `${render(record)}\n`;

export const formatterOf = (format: LogFormat): TextFormatter => (format === 'json' ? jsonLine : textLine);

/** A synchronous sink writing each formatted record with `write`. */
export const lineSink = (formatter: TextFormatter, write: LineWriter): Sink => (record) => write(formatter(record));

/** The sink of the `foliwake` categories: scrubbed, given the trace IDs, then redacted by field and by pattern. */
export const cleanSink = (format: LogFormat, write: LineWriter): Sink => redactByField(scrubbing(withTraceIds(lineSink(redactByPattern(formatterOf(format), SECRET_PATTERNS), write))));
