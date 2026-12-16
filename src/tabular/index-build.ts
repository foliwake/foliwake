// `foliwake index build` (design §8.2, §9.3): rows of CSV/JSONL inputs → one `.fwix`, under the dataset
// document's public-projection policy. Order of work: policy and schema acceptance before any row is read; rows
// projected (publicness, types, secrets) into an external sort; sorted records written with the writer core;
// every sorted row counted into the file; the whole check on the new file; then the rename into place. Output for
// people holds names and counts only.
import { mkdtempSync } from 'node:fs';
import { chmod, lstat, open, rename, rm, type FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { IndexedFileWriter, verifyIndexedFile, type VerifyReport } from '@foliwake/indexed-file';
import {
  acceptedPlans,
  type AcceptedFilePlan,
  type CsvDelimiter,
  fileEntry,
  LIMITS,
  parseDatasetDocument,
  RowProjector,
  TabularError,
} from '@foliwake/tabular-core';

import { compareWithExisting } from './existing-file.js';
import { ExternalSorter, type SortEntry } from './external-sort.js';
import { fileRangeSource } from './file-source.js';
import { type InputFormat, inputRows, inputSpec } from './input-rows.js';
import { groupedRecords, type RecordOut } from './records-of-entries.js';
import { onInterrupt } from './scratch.js';
import { siteSecrets } from './site-secrets.js';
import { writeAll } from './write-all.js';

export interface BuildOptions extends PlannedBuild {
  datasetFile: string;
  fileName: string;
}

/** A build whose plan is accepted already. */
export interface PlannedBuild {
  inputs: string[];
  out: string;
  blockSize: number;
  memoryBytes: number;
  workDir?: string;
  format?: InputFormat;
  delimiter?: CsvDelimiter;
  /** The site configuration file the command chose; absent when there is none (no secret check). */
  configFile?: string;
  /** Called before the first row of each input, with the number of rows read before it. */
  onInput?: (input: string, rowsBefore: number) => void;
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
  /** Scratch paths that could not be removed (empty when everything was cleaned up). */
  scratchLeft: string[];
}

/** The dataset document: at most 64 KiB, strict UTF-8, read through a bounded handle. */
async function readDocument(file: string): Promise<string> {
  const handle = await open(file, 'r');
  try {
    const buffer = new Uint8Array(LIMITS.documentBytes + 1);
    let length = 0;
    // Reads until the end or the first byte past the limit: one read may return less than the file holds.
    for (let n = 1; n > 0 && length < buffer.length; length += n) {
      n = (await handle.read(buffer, length, buffer.length - length, length)).bytesRead;
    }
    if (length > LIMITS.documentBytes) throw new TabularError('SOURCE_CONFIG_INVALID', `${file}: over 64 KiB`);
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length));
  } catch (error) {
    if (error instanceof TypeError) throw new TabularError('SOURCE_CONFIG_INVALID', `${file}: not UTF-8 text`);
    throw error;
  } finally {
    await handle.close();
  }
}

/** The accepted plan of the named file, after every policy rule and the schema acceptance; no row read yet. */
async function planOf(options: BuildOptions): Promise<AcceptedFilePlan> {
  const document = parseDatasetDocument(await readDocument(options.datasetFile));
  const { dataset } = fileEntry(document, options.fileName);
  try {
    return acceptedPlans(dataset).find((p) => p.file.name === options.fileName)!;
  } catch (error) {
    throw await compareWithExisting(error, options.out, dataset, options.fileName);
  }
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
async function sortRows(options: PlannedBuild, projector: RowProjector, sorter: ExternalSorter): Promise<ReadCounts> {
  const counts = { rows: 0, notPublic: 0 };
  for (const input of options.inputs) {
    const spec = inputSpec(input, options.format, options.delimiter);
    options.onInput?.(input, counts.rows);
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
      throw new TabularError(error.code, `${input}: ${error.message}`, error.fault);
    }
    throw error;
  }
}

async function copyInto(target: FileHandle, source: string): Promise<void> {
  const handle = await open(source, 'r');
  try {
    const chunk = Buffer.alloc(1_048_576);
    for (let position = 0; ;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (bytesRead === 0) return;
      await writeAll(target, chunk.subarray(0, bytesRead));
      position += bytesRead;
    }
  } finally {
    await handle.close();
  }
}

/** Opens each work file in turn; a failure closes what was already opened. */
async function openWorkFiles(files: string[]): Promise<FileHandle[]> {
  const handles: FileHandle[] = [];
  try {
    for (const file of files) handles.push(await open(file, 'wx', 0o600));
    return handles;
  } catch (error) {
    await Promise.allSettled(handles.map((handle) => handle.close()));
    throw error;
  }
}

/** Writes the sorted records with the writer core: blocks and leaf pages to work files, then the head. */
async function writeParts(plan: AcceptedFilePlan, records: AsyncIterable<RecordOut>, work: string, blockSize: number) {
  const [dataPath, leafPath] = [path.join(work, 'data.bin'), path.join(work, 'leaves.bin')];
  const [data, leaves] = (await openWorkFiles([dataPath, leafPath])) as [FileHandle, FileHandle];
  try {
    const sink = (handle: FileHandle) => (chunk: Uint8Array) => writeAll(handle, chunk);
    const writer = new IndexedFileWriter({ meta: plan.meta, blockSize, onData: sink(data), onLeaf: sink(leaves) });
    for await (const record of records) await writer.add(record.key, record.payload);
    const result = await writer.finish();
    return { result, dataPath, leafPath };
  } finally {
    await Promise.allSettled([data.close(), leaves.close()]);
  }
}

/**
 * The file itself, with the permissions that the umask gives a new file. Its staging folder is private, so nobody else
 * reads it before the whole check.
 */
async function assemble(parts: Awaited<ReturnType<typeof writeParts>>, target: string): Promise<void> {
  const out = await open(target, 'wx');
  try {
    await writeAll(out, parts.result.head);
    if (parts.result.header.levels === 2) await copyInto(out, parts.leafPath);
    await copyInto(out, parts.dataPath);
    await out.sync();
  } finally {
    await out.close();
  }
}

/** A file that is replaced keeps who may read it: the new one gets its permissions. */
async function keepPermissions(file: string, replaced: string): Promise<void> {
  const before = await lstat(replaced).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (before?.isFile()) await chmod(file, before.mode & 0o777);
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
function workFolder(parent: string | undefined): string {
  return mkdtempSync(path.join(parent ?? os.tmpdir(), 'foliwake-index-'));
}

/**
 * The staging folder of the output: a private (0700) folder with a random name next to it, on the same file system,
 * so the verified file moves to --out by one atomic rename and is never readable by others before that.
 */
function stagingFolder(out: string): string {
  return mkdtempSync(path.join(path.dirname(out), `.${path.basename(out)}.staging-`));
}

/** Removes every scratch path, each on its own; returns the paths that could not be removed. */
async function removeScratch(paths: string[]): Promise<string[]> {
  const results = await Promise.allSettled(paths.map((p) => rm(p, { recursive: true, force: true })));
  return paths.filter((_, i) => results[i]!.status === 'rejected');
}

/** Every sorted row must have reached the writer: a short read or write can never make a shorter valid file. */
function checkCounts(sorted: number, written: number): void {
  if (sorted !== written) {
    throw new Error(`the build sorted ${sorted} rows but wrote ${written}: nothing was written to --out`);
  }
}

async function build(options: PlannedBuild, plan: AcceptedFilePlan, work: string, partial: string) {
  const secrets = await siteSecrets(options.configFile);
  const projector = new RowProjector(plan, secrets.leaksSecret);
  const sorter = new ExternalSorter(work, options.memoryBytes);
  const counts = await sortRows(options, projector, sorter);
  const tally = { entries: 0 };
  const parts = await writeParts(plan, groupedRecords(plan, sorter.sorted(), tally), work, options.blockSize);
  checkCounts(sorter.stats.entries, tally.entries);
  await assemble(parts, partial);
  const report = await verifyPath(partial);
  await keepPermissions(partial, path.resolve(options.out));
  await rename(partial, path.resolve(options.out));
  return { counts, report, levels: parts.result.header.levels, secrets, sorter };
}

/** Builds one indexed file. Nothing is left at `out` unless the whole check passed; scratch is always removed. */
export async function buildIndexFile(options: BuildOptions): Promise<BuildReport> {
  return buildPlanned(options, await planOf(options));
}

/** The same with an accepted plan. */
export async function buildPlanned(options: PlannedBuild, plan: AcceptedFilePlan): Promise<BuildReport> {
  const scratch: string[] = [];
  // Watched before any scratch exists and until it is gone: an interruption at any point removes what was made.
  const stopWatching = onInterrupt(scratch);
  try {
    // Made synchronously and recorded at once: no interruption can come between a folder and its record.
    scratch.push(workFolder(options.workDir));
    scratch.push(stagingFolder(path.resolve(options.out)));
    const [work, staging] = scratch as [string, string];
    const report = await finished(options, plan, work, path.join(staging, 'file.fwix'));
    report.scratchLeft = await removeScratch(scratch);
    return report;
  } catch (error) {
    throw withScratchNote(error, await removeScratch(scratch));
  } finally {
    stopWatching();
  }
}

/** The original failure, its message extended with the private scratch folders that could not be removed. */
function withScratchNote(error: unknown, left: string[]): unknown {
  if (left.length > 0 && error instanceof Error) error.message += ` (could not remove: ${left.join(', ')})`;
  return error;
}

/** Builds, checks and moves the file into place; the report holds counts and names only. */
async function finished(options: PlannedBuild, plan: AcceptedFilePlan, work: string, partial: string) {
  const { counts, report, levels, secrets, sorter } = await build(options, plan, work, partial);
  return {
    file: plan.file.name,
    dataset: plan.dataset.name,
    ...counts,
    records: report.records,
    blocks: report.blocks,
    leaves: report.leaves,
    levels,
    bytes: report.header.fileSize,
    schemaDigest: plan.schemaDigest,
    columns: plan.columns.map((c) => c.name),
    secretCheck: secrets.summary,
    sort: { runs: sorter.stats.runs, mergePasses: sorter.stats.mergePasses },
    scratchLeft: [] as string[],
  } satisfies BuildReport;
}

/** The whole check of an existing file, for `foliwake index verify`. */
export async function verifyIndexFile(file: string): Promise<VerifyReport> {
  return verifyPath(file);
}
