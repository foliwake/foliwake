// One way to check a file's bytes against its format, for every path a file comes in by: a page's data file, a
// pointer's local copy, `foliwake dev`, an upload and an object of the store. A `whole` format is checked over the
// bytes held in memory, a `head` format over its first bytes, and a `stream` format over its first bytes and then
// whole, in pieces and in bounded memory. No path may accept a `stream` format by its head alone: without a source of
// the whole file the check throws, and a file too large for the whole check is refused.
import { type FileHandle, open } from 'node:fs/promises';

import { type ByteReader, readerOfHandle } from './byte-reader.js';
import { type ByteSource, handleSource, SourceCut } from './byte-source.js';
import type { DataSettings, FileCheck, FileFormat, FileKind, FileProblem } from './kinds.js';
import { WHOLE_VALIDATION_MAX } from './limits.js';
import { limitOf, sizeText, tooLargeProblem } from './size-limits.js';

/** Why a file of this size cannot be checked whole, so it is not accepted at any setting; null when it can. */
export function uncheckableProblem(format: FileFormat, label: string, size: number): FileProblem | null {
  if (format.validate !== 'stream' || size <= WHOLE_VALIDATION_MAX) return null;
  const bound = sizeText(WHOLE_VALIDATION_MAX);
  const rule = `a ${format.ext} file is accepted only after a check of the whole file, today at most ${bound}`;
  return {
    code: 'CONTENT_DATA_TOO_LARGE',
    message: `${label} is ${sizeText(size)}; ${rule}.`,
    fix: 'Split the data into several files under that size. Raising the size limit of the site does not change it.',
  };
}

/** Why a file's size refuses it on a site: no whole check can cover it, or it is over its kind's limit; or null. */
export function sizeProblem(
  file: { kind: FileKind; format: FileFormat; label: string },
  settings: Pick<DataSettings, 'limits' | 'settingName'>,
  size: number,
): FileProblem | null {
  const uncheckable = uncheckableProblem(file.format, file.label, size);
  if (uncheckable !== null) return uncheckable;
  if (size <= limitOf(file.kind, settings).maxBytes) return null;
  return tooLargeProblem(file.kind, settings, file.label, size);
}

/**
 * The format's check: over `reader` (what `bytesToCheck` says), then, for a `stream` format, over the whole file from
 * `source`. `source` is null where only the first bytes are at hand; a `stream` format is a programming error there.
 */
export async function checkFormat(
  format: FileFormat,
  reader: ByteReader,
  source: ByteSource | null,
  label: string,
): Promise<FileCheck> {
  const uncheckable = uncheckableProblem(format, label, reader.size);
  if (uncheckable !== null) return { ok: false, ...uncheckable };
  const first = format.check(reader, label);
  if (!first.ok || format.validate !== 'stream') return first;
  if (source === null || !format.checkWhole) throw new Error(`${format.ext}: the whole file must be checked`);
  return format.checkWhole(source, label);
}

// What changes when the open file is written to. Not its ctime: a preview that pins the folder with hard links changes
// that, and not a byte.
async function stateOf(handle: FileHandle): Promise<string> {
  const { size, mtimeNs } = await handle.stat({ bigint: true });
  return `${size}:${mtimeNs}`;
}

/**
 * The format's check of an open file of `size` bytes (its size when it was found); null when the file changed
 * meanwhile, so what was checked may not be what it holds now.
 */
export async function checkHandle(handle: FileHandle, size: number, format: FileFormat, label: string) {
  const before = await stateOf(handle);
  const reader = await readerOfHandle(handle, size, format);
  if (reader === null) return null;
  try {
    const checked = await checkFormat(format, reader, handleSource(handle, size), label);
    return (await stateOf(handle)) === before ? checked : null;
  } catch (error) {
    if (error instanceof SourceCut) return null;
    throw error;
  }
}

/** The format's check of the file at `realPath` of `size` bytes; null when it changed while it was read. */
export async function checkFile(realPath: string, size: number, format: FileFormat, label: string) {
  const handle = await open(realPath, 'r');
  try {
    return await checkHandle(handle, size, format, label);
  } finally {
    await handle.close();
  }
}
