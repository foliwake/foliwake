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
function byteStream(spec: InputSpec): { stream: Readable; done: Promise<void> } {
  const raw = spec.path === '-' ? process.stdin : createReadStream(spec.path);
  if (!spec.gzip) return { stream: raw, done: Promise.resolve() };
  const gunzip = createGunzip();
  // Settled at once: a failure is never an unhandled rejection; the reader sees it through the stream.
  const done = pipeline(raw, gunzip).then(
    () => undefined,
    () => undefined,
  );
  return { stream: gunzip, done };
}

/** The text of an input, decoded as strict UTF-8, chunk by chunk. */
async function* textChunks(spec: InputSpec): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const { stream, done } = byteStream(spec);
  try {
    for await (const chunk of stream) yield decoder.decode(chunk as Uint8Array, { stream: true });
    yield decoder.decode();
  } catch (error) {
    if (error instanceof TypeError) throw new TabularError('INPUT_INVALID', `${spec.path}: not UTF-8 text`);
    if (isGzipError(error)) throw new TabularError('INPUT_INVALID', `${spec.path}: not valid gzip data`);
    throw error;
  } finally {
    // Also when the build stops early: the file (and gzip) streams are closed, never left open.
    stream.destroy();
    // The pipeline settles once both streams are torn down; its error (if any) was already the reader's.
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
        throw new TabularError('INPUT_INVALID', `${spec.path}: ${rule}`);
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
  for await (const text of textChunks(spec)) for (const object of parser.push(text)) yield jsonRow(object);
  for (const object of parser.end()) yield jsonRow(object);
}

/** The data rows of an input, in input order. */
export function inputRows(spec: InputSpec): AsyncGenerator<SourceRow> {
  return spec.format === 'csv' ? csvRows(spec) : jsonlRows(spec);
}
