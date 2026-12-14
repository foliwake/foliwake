// `foliwake index build` (design §8.2, §9.3): rows of CSV/JSONL inputs → one `.fwix`, under the dataset
// document's public-projection policy. Order of work: policy and schema acceptance before any row is read; rows
// projected (publicness, types, secrets) into an external sort; sorted records written with the writer core;
// the whole check on the new file; then the rename into place. Output for people holds names and counts only.
import { randomBytes } from 'node:crypto';
import { mkdtemp, open, readFile, rename, rm, stat, type FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { IndexedFileWriter, verifyIndexedFile, type VerifyReport } from '@foliwake/indexed-file';
import {
  type CsvDelimiter,
  fileEntry,
  type FilePlan,
  LIMITS,
  parseDatasetDocument,
  planDataset,
  requireAcceptedSchema,
  RowProjector,
  TabularError,
} from '@foliwake/tabular-core';

import { ExternalSorter, type SortEntry } from './external-sort.js';
import { fileRangeSource } from './file-source.js';
import { type InputFormat, inputRows, inputSpec } from './input-rows.js';
import { groupedRecords, type RecordOut } from './records-of-entries.js';
import { siteSecrets } from './site-secrets.js';

export interface BuildOptions {
  inputs: string[];
  datasetFile: string;
  fileName: string;
  out: string;
  blockSize: number;
  memoryBytes: number;
  workDir?: string;
  format?: InputFormat;
  delimiter?: CsvDelimiter;
  config?: string;
}

export interface BuildReport {
  file: string;
  dataset: string;
  rows: number;
  notPublic: number;
  records: number;
  blocks: number;
  leaves: number;
  levels: number;
  bytes: number;
  schemaDigest: string;
  columns: string[];
  secretCheck: string;
  sort: { runs: number; mergePasses: number };
}

async function readDocument(file: string): Promise<string> {
  const size = (await stat(file)).size;
  if (size > LIMITS.documentBytes) throw new TabularError('SOURCE_CONFIG_INVALID', `${file}: over 64 KiB`);
  return readFile(file, 'utf8');
}

/** The plan of the named file, after every policy rule and the schema acceptance. */
async function planOf(options: BuildOptions): Promise<{ plan: FilePlan; digest: string }> {
  const document = parseDatasetDocument(await readDocument(options.datasetFile));
  const { dataset } = fileEntry(document, options.fileName);
  const plans = planDataset(dataset);
  const digest = requireAcceptedSchema(dataset, plans);
  return { plan: plans.find((p) => p.file.name === options.fileName)!, digest };
}

function sortEntry(projected: { key: Uint8Array; row: Uint8Array; primaryKey: Uint8Array | null }, ordinal: number) {
  const primaryKey = projected.primaryKey ?? new Uint8Array(0);
  return { key: projected.key, primaryKey, row: projected.row, ordinal } satisfies SortEntry;
}

interface ReadCounts {
  rows: number;
  notPublic: number;
}

/** Reads every input row in order, projects it and adds its record to the sort. */
async function sortRows(options: BuildOptions, projector: RowProjector, sorter: ExternalSorter): Promise<ReadCounts> {
  const counts = { rows: 0, notPublic: 0 };
  for (const input of options.inputs) {
    const spec = inputSpec(input, options.format, options.delimiter);
    for await (const row of withInputName(inputRows(spec), input)) {
      counts.rows += 1;
      const projected = projector.project(row, counts.rows);
      if (projected === null) counts.notPublic += 1;
      else await sorter.add(sortEntry(projected, counts.rows));
    }
  }
  return counts;
}

/** Adds the input's name to an input refusal (its row and line numbers are only meaningful with it). */
async function* withInputName<T>(rows: AsyncGenerator<T>, input: string): AsyncGenerator<T> {
  try {
    yield* rows;
  } catch (error) {
    if (error instanceof TabularError && error.code === 'INPUT_INVALID' && !error.message.startsWith(input)) {
      throw new TabularError(error.code, `${input}: ${error.message}`);
    }
    throw error;
  }
}

/** A sink that appends to a work file in order. */
function appender(handle: FileHandle): (chunk: Uint8Array) => Promise<void> {
  return async (chunk) => {
    await handle.write(chunk);
  };
}

async function copyInto(target: FileHandle, source: string): Promise<void> {
  const handle = await open(source, 'r');
  try {
    const chunk = Buffer.alloc(1_048_576);
    for (let position = 0; ;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (bytesRead === 0) return;
      await target.write(chunk.subarray(0, bytesRead));
      position += bytesRead;
    }
  } finally {
    await handle.close();
  }
}

interface Written {
  levels: 1 | 2;
}

/** Writes the sorted records with the writer core: blocks and leaf pages to work files, then the file itself. */
async function writeFile(
  plan: FilePlan,
  records: AsyncIterable<RecordOut>,
  work: string,
  target: string,
  blockSize: number,
): Promise<Written> {
  const [dataPath, leafPath] = [path.join(work, 'data.bin'), path.join(work, 'leaves.bin')];
  const [data, leaves] = await Promise.all([open(dataPath, 'wx', 0o600), open(leafPath, 'wx', 0o600)]);
  let result;
  try {
    const writer = new IndexedFileWriter({
      meta: plan.meta,
      blockSize,
      onData: appender(data),
      onLeaf: appender(leaves),
    });
    for await (const record of records) await writer.add(record.key, record.payload);
    result = await writer.finish();
  } finally {
    await Promise.all([data.close(), leaves.close()]);
  }
  const out = await open(target, 'wx', 0o644);
  try {
    await out.write(result.head);
    if (result.header.levels === 2) await copyInto(out, leafPath);
    await copyInto(out, dataPath);
    await out.sync();
  } finally {
    await out.close();
  }
  return { levels: result.header.levels };
}

async function verifyPath(file: string): Promise<VerifyReport> {
  const { source, close } = await fileRangeSource(file);
  try {
    return await verifyIndexedFile(source);
  } finally {
    await close();
  }
}

/** A private work folder (mode 0700, random name) under `parent`; removed by the caller in `finally`. */
async function workFolder(parent: string | undefined): Promise<string> {
  return mkdtemp(path.join(parent ?? os.tmpdir(), 'foliwake-index-'));
}

function partialPath(out: string): string {
  return path.join(path.dirname(out), `.${path.basename(out)}.partial-${randomBytes(6).toString('hex')}`);
}

/** Builds one indexed file. Nothing is left at `out` unless the whole check passed. */
export async function buildIndexFile(options: BuildOptions): Promise<BuildReport> {
  const { plan, digest } = await planOf(options);
  const secrets = await siteSecrets(options.config);
  const projector = new RowProjector(plan, secrets.leaksSecret);
  const work = await workFolder(options.workDir);
  const partial = partialPath(path.resolve(options.out));
  try {
    const sorter = new ExternalSorter(work, options.memoryBytes);
    const counts = await sortRows(options, projector, sorter);
    const records = groupedRecords(plan, sorter.sorted());
    const { levels } = await writeFile(plan, records, work, partial, options.blockSize);
    const report = await verifyPath(partial);
    await rename(partial, path.resolve(options.out));
    return {
      file: plan.file.name,
      dataset: plan.dataset.name,
      ...counts,
      records: report.records,
      blocks: report.blocks,
      leaves: report.leaves,
      levels,
      bytes: report.header.fileSize,
      schemaDigest: digest,
      columns: plan.columns.map((c) => c.name),
      secretCheck: secrets.summary,
      sort: { runs: sorter.stats.runs, mergePasses: sorter.stats.mergePasses },
    };
  } finally {
    await rm(partial, { force: true });
    await rm(work, { recursive: true, force: true });
  }
}

/** The whole check of an existing file, for `foliwake index verify`. */
export async function verifyIndexFile(file: string): Promise<VerifyReport> {
  return verifyPath(file);
}
