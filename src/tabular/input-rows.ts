// The rows of one input file of `foliwake index build`: CSV or JSONL, plain or gzip, a path or standard input.
// Read as a stream; refusals name the input and a record or line number, never a value.
import { createReadStream } from 'node:fs';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

import { CsvParser, type CsvDelimiter, JsonlParser, type SourceRow, TabularError } from '@foliwake/tabular-core';

export type InputFormat = 'csv' | 'jsonl';

export interface InputSpec {
  /** A path, or "-" for standard input. */
  path: string;
  format: InputFormat;
  gzip: boolean;
  delimiter: CsvDelimiter;
}

const FORMATS: Record<string, InputFormat> = { csv: 'csv', tsv: 'csv', jsonl: 'jsonl', ndjson: 'jsonl' };

/** The format of an input from its name (`.csv`, `.tsv`, `.jsonl`, `.ndjson`, each also with `.gz`) or a flag. */
export function inputSpec(path: string, format?: InputFormat, delimiter?: CsvDelimiter): InputSpec {
  const gzip = path.endsWith('.gz');
  const extension = (gzip ? path.slice(0, -3) : path).split('.').pop()?.toLowerCase() ?? '';
  const chosen = format ?? FORMATS[extension];
  if (chosen === undefined) {
    throw new TabularError('INPUT_INVALID', `${path}: name the format with --format (csv or jsonl)`);
  }
  return { path, format: chosen, gzip, delimiter: delimiter ?? (extension === 'tsv' ? '\t' : ',') };
}

/** The bytes of an input. With gzip, a pipeline: an error of either stream ends both and reaches the reader. */
interface Bytes {
  stream: Readable;
  /** Settles when the pipeline is done: its error, or null. Settled at once, never an unhandled rejection. */
  done: Promise<unknown>;
  /** After the end: refuses compressed input the decompressor did not consume (data after the last member). */
  checkConsumed: () => void;
}

function byteStream(spec: InputSpec): Bytes {
  const raw = spec.path === '-' ? process.stdin : createReadStream(spec.path);
  if (!spec.gzip) return { stream: raw, done: Promise.resolve(null), checkConsumed: () => {} };
  let compressed = 0;
  raw.on('data', (chunk: Buffer) => {
    compressed += chunk.length;
  });
  const gunzip = createGunzip();
  const done = pipeline(raw, gunzip).then(
    () => null,
    (error: unknown) => error,
  );
  const checkConsumed = () => {
    if (gunzip.bytesWritten !== compressed) {
      throw new TabularError('INPUT_INVALID', `${spec.path}: data after the end of the gzip stream`);
    }
  };
  return { stream: gunzip, done, checkConsumed };
}

const LINE_FEED = 0x0a;

/** The bytes cut after each line feed (no byte of a longer UTF-8 character is one). */
function* linesOf(bytes: Uint8Array): Generator<Uint8Array> {
  for (let start = 0; start < bytes.length;) {
    const end = bytes.indexOf(LINE_FEED, start);
    const next = end < 0 ? bytes.length : end + 1;
    yield bytes.subarray(start, next);
    start = next;
  }
}

/**
 * The text of an input, decoded as strict UTF-8, chunk by chunk; every byte of it, or a refusal. With `byLine` it
 * comes line by line, so a reader that stops early is not told of bytes after the line it needed.
 */
async function* textChunks(spec: InputSpec, byLine = false): AsyncGenerator<string> {
  // For CSV the parser removes the one byte order mark it allows; JSONL lets the decoder drop it.
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: spec.format === 'csv' });
  const { stream, done, checkConsumed } = byteStream(spec);
  try {
    for await (const chunk of stream) {
      const bytes = chunk as Uint8Array;
      for (const part of byLine ? linesOf(bytes) : [bytes]) yield decoder.decode(part, { stream: true });
    }
    // The decompressor may stop before the end of its input (data after the last member): that is checked first,
    // as the pipeline then ends with an abort of the unread file.
    const failure = await done;
    checkConsumed();
    if (failure !== null) throw failure;
    yield decoder.decode();
  } catch (error) {
    if (error instanceof TypeError) throw new TabularError('INPUT_INVALID', `${spec.path}: not UTF-8 text`);
    if (isGzipError(error)) throw new TabularError('INPUT_INVALID', `${spec.path}: not valid gzip data`);
    throw error;
  } finally {
    // Also when the build stops early: the file (and gzip) streams are closed, never left open.
    stream.destroy();
    await done;
  }
}

function isGzipError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && String(error.code).startsWith('Z_');
}

function csvRow(header: Map<string, number>, fields: string[]): SourceRow {
  return {
    fieldCount: fields.length,
    get: (name) => {
      const index = header.get(name);
      return { kind: 'csv', text: index === undefined ? undefined : fields[index] };
    },
  };
}

function csvHeader(fields: string[], path: string): Map<string, number> {
  const header = new Map<string, number>();
  fields.forEach((name, i) => {
    if (name === '' || header.has(name))
      throw new TabularError('INPUT_INVALID', `${path}: header field ${i + 1} is empty or repeated`);
    header.set(name, i);
  });
  return header;
}

/**
 * The fields of the header record of a CSV input, or null when it has none. The input is decoded and parsed line by
 * line, so nothing after the header is looked at.
 */
export async function headerFields(spec: InputSpec): Promise<string[] | null> {
  const parser = new CsvParser(spec.delimiter);
  for await (const line of textChunks(spec, true)) {
    const [header] = parser.push(line);
    if (header !== undefined) return header;
  }
  return parser.end()[0] ?? null;
}

async function* csvRows(spec: InputSpec): AsyncGenerator<SourceRow> {
  const parser = new CsvParser(spec.delimiter);
  let header: Map<string, number> | null = null;
  let record = 0;
  const rows = function* (records: string[][]): Generator<SourceRow> {
    for (const fields of records) {
      record += 1;
      if (header === null) {
        header = csvHeader(fields, spec.path);
        continue;
      }
      if (fields.length !== header.size) {
        const rule = `record ${record} has ${fields.length} fields, the header ${header.size}`;
        const fault = { kind: 'width', record, fields: fields.length, columns: header.size } as const;
        throw new TabularError('INPUT_INVALID', `${spec.path}: ${rule}`, fault);
      }
      yield csvRow(header, fields);
    }
  };
  for await (const text of textChunks(spec)) yield* rows(parser.push(text));
  yield* rows(parser.end());
  if (header === null) throw new TabularError('INPUT_INVALID', `${spec.path}: a CSV input needs a header row`);
}

function jsonRow(object: Record<string, unknown>): SourceRow {
  return {
    fieldCount: Object.keys(object).length,
    get: (name) => ({ kind: 'json', value: Object.hasOwn(object, name) ? object[name] : undefined }),
  };
}

async function* jsonlRows(spec: InputSpec): AsyncGenerator<SourceRow> {
  const parser = new JsonlParser();
  for await (const text of textChunks(spec)) {
    for (const object of parser.push(text)) yield jsonRow(object);
  }
  for (const object of parser.end()) yield jsonRow(object);
}

/** The data rows of an input, in input order. */
export function inputRows(spec: InputSpec): AsyncGenerator<SourceRow> {
  return spec.format === 'csv' ? csvRows(spec) : jsonlRows(spec);
}
