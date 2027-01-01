// One way to check a file's bytes against its format, for every path a file comes in by: a page's data file, a
// pointer's local copy, `foliwake dev`, an upload and an object of the store. A `whole` format is checked over the
// bytes held in memory, a `head` format over its first bytes, and a `stream` format over its first bytes and then
// whole, in pieces and in bounded memory, on a thread of its own (check-pool/). No path may accept a `stream` format by
// its head alone: without a source of the whole file the check throws, and a file too large for the whole check is
// refused.
import { type FileHandle, open } from 'node:fs/promises';

import { isDownloadOnly } from '@foliwake/release-formats/download-only';

import { type ByteReader, readerOfHandle } from './byte-reader.js';
import { type ByteSource, handleSource, SourceCut } from './byte-source.js';
import { type CheckPool, type PoolCheck, checkPool } from './check-pool/pool.js';
import { CheckUnfinished } from './check-pool/unfinished.js';
import type { DataSettings, FileCheck, FileFormat, FileKind, FileProblem } from './kinds.js';
import { WHOLE_VALIDATION_MAX, largeCheckDeadlineMs } from './limits.js';
import { limitOf, sizeText, tooLargeProblem } from './size-limits.js';

/**
 * Whether a file is too large for its whole check to run inside a request: a `stream` format over `over` bytes. Such an
 * object is relied on only with a validation receipt; nothing that asks about it checks it (upload/stored.ts).
 */
export const isLargeStream = (format: FileFormat, size: number, over: number = WHOLE_VALIDATION_MAX): boolean =>
  format.validate === 'stream' && size > over;

/** Whether a stored object is too large to be read whole within a request: such a stream, or a large download. */
export const isLongRead = (format: FileFormat, size: number, over: number = WHOLE_VALIDATION_MAX): boolean =>
  isLargeStream(format, size, over) || (isDownloadOnly(format.ext) && size > over);

/**
 * Why a file of this size is not accepted as a plain file of the content; null when it is. A large `stream` file comes
 * in only by an upload and a pointer: its whole check takes minutes, which no page, sync or publish waits for.
 */
export function uncheckableProblem(format: FileFormat, label: string, size: number): FileProblem | null {
  if (!isLargeStream(format, size)) return null;
  const bound = sizeText(WHOLE_VALIDATION_MAX);
  return {
    code: 'CONTENT_DATA_TOO_LARGE',
    message: `${label} is ${sizeText(size)}; a ${format.ext} file over ${bound} is linked only through a pointer.`,
    fix: 'Run `foliwake asset add <file>`: it uploads the file and writes the pointer to commit in its place.',
  };
}

/** Why the size of a file of the content refuses it on a site: it needs a pointer, or is over its kind's limit. */
export function sizeProblem(
  file: { kind: FileKind; format: FileFormat; label: string },
  settings: Pick<DataSettings, 'limits' | 'settingName'>,
  size: number,
): FileProblem | null {
  const uncheckable = uncheckableProblem(file.format, file.label, size);
  return uncheckable ?? limitProblem(file, settings, size);
}

/** Why a size is over the limit of its kind on a site; null when it is not. */
export function limitProblem(
  file: { kind: FileKind; label: string },
  settings: Pick<DataSettings, 'limits' | 'settingName'>,
  size: number,
): FileProblem | null {
  if (size <= limitOf(file.kind, settings).maxBytes) return null;
  return tooLargeProblem(file.kind, settings, file.label, size);
}

/** How a check of a whole file is run: whether it may be refused when the pool is full, and what stops it. */
export interface CheckRun {
  /** Aborted when nobody waits for the verdict any more: a client that went away, a cancelled sync. */
  signal?: AbortSignal | undefined;
  /** `refuse`: an upload, whose client asks again; by default the check waits its turn. */
  whenBusy?: PoolCheck['whenBusy'];
  /** The pool of the process, unless a test brings its own. */
  pool?: Pick<CheckPool, 'check'>;
  /** A stored `stream` object over this size needs its receipt (isLargeStream); tests lower it to use small files. */
  largeOver?: number;
  /** The time of the check, its reads included; default: by the size of the file. Tests lower it. */
  deadlineMs?: number | undefined;
  /** A command that waits as long as it takes may check a large `stream` file itself (`asset add`). */
  anySize?: boolean;
}

/**
 * The format's check: over `reader` (what `bytesToCheck` says), then, for a `stream` format, over the whole file from
 * `source`, on a thread of the check pool. `source` is null where only the first bytes are at hand; a `stream` format
 * is a programming error there. Without a verdict it throws (check-pool/unfinished.ts): that is never a pass.
 */
export async function checkFormat(
  file: { format: FileFormat; label: string },
  reader: ByteReader,
  source: ByteSource | null,
  run: CheckRun = {},
): Promise<FileCheck> {
  const { format, label } = file;
  const uncheckable = run.anySize ? null : uncheckableProblem(format, label, reader.size);
  if (uncheckable !== null) return { ok: false, ...uncheckable };
  const first = format.check(reader, label);
  if (!first.ok || format.validate !== 'stream') return first;
  if (source === null) throw new Error(`${format.ext}: the whole file must be checked`);
  return checkWhole(file, source, run);
}

/** The whole check of a `stream` format on a thread of the pool; `before`: its first reads, within the same limits. */
export function checkWhole(
  { format, label }: { format: FileFormat; label: string },
  source: ByteSource,
  run: CheckRun = {},
  before?: PoolCheck['before'],
): Promise<FileCheck> {
  const { signal, whenBusy = 'wait', pool = checkPool() } = run;
  const deadlineMs =
    run.deadlineMs ?? (isLargeStream(format, source.size) ? largeCheckDeadlineMs(source.size) : undefined);
  return pool.check({ ext: format.ext, label, source, signal, whenBusy, before, deadlineMs });
}

// What changes when the open file is written to. Not its ctime: a hard link to the file, as a sync makes one for a
// file it keeps, changes that, and not a byte.
async function stateOf(handle: FileHandle): Promise<string> {
  const { size, mtimeNs } = await handle.stat({ bigint: true });
  return `${size}:${mtimeNs}`;
}

/** A file on disk to check: its size when it was found, its format, and how a message names it. */
export interface FileToCheck {
  size: number;
  format: FileFormat;
  label: string;
}

/** The format's check of an open file; null when the file changed meanwhile: the verdict may not be about it now. */
export async function checkHandle(handle: FileHandle, file: FileToCheck, run: CheckRun = {}) {
  const before = await stateOf(handle);
  const reader = await readerOfHandle(handle, file.size, file.format);
  if (reader === null) return null;
  try {
    const checked = await checkFormat(file, reader, handleSource(handle, file.size), run);
    return (await stateOf(handle)) === before ? checked : null;
  } catch (error) {
    if (error instanceof SourceCut) return null;
    throw error;
  }
}

/** The format's check of the file at `realPath`; null when it changed while it was read. */
export async function checkFile(realPath: string, file: FileToCheck, run: CheckRun = {}) {
  const handle = await open(realPath, 'r');
  try {
    return await checkHandle(handle, file, run);
  } finally {
    await handle.close();
  }
}

/** The check of a file's first bytes alone: it may refuse the file and never accepts a `stream` format. */
export async function checkHead(realPath: string, file: FileToCheck): Promise<FileCheck> {
  const handle = await open(realPath, 'r');
  try {
    return await checkHeadOfHandle(handle, file);
  } finally {
    await handle.close();
  }
}

/** The same of an open file. */
export async function checkHeadOfHandle(handle: FileHandle, file: FileToCheck): Promise<FileCheck> {
  const reader = await readerOfHandle(handle, file.size, file.format);
  return reader === null ? changed(file.label) : file.format.check(reader, file.label);
}

/** The check of a page's file, where a file that changed or a check without a verdict is a problem of the page. */
export async function checkPageFile(realPath: string, file: FileToCheck, run: CheckRun = {}): Promise<FileCheck> {
  try {
    return (await checkFile(realPath, file, run)) ?? changed(file.label);
  } catch (error) {
    if (error instanceof CheckUnfinished) return unchecked(file.label, error);
    throw error;
  }
}

function changed(label: string): FileCheck {
  const fix = 'Save the file again and repeat; it changed while it was read.';
  return { ok: false, code: 'CONTENT_DATA_INVALID', message: `${label} changed while it was read.`, fix };
}

function unchecked(label: string, error: CheckUnfinished): FileCheck {
  const fix = 'Try again when the computer is less busy. If it happens again, split the data into smaller files.';
  return { ok: false, code: 'CONTENT_DATA_UNCHECKED', message: `${label} is not checked: ${error.message}.`, fix };
}
