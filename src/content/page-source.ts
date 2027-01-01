// Reading one page file (§2): size limit, UTF-8, stable codes and their fixes (page.ts).
import { readFile, stat } from 'node:fs/promises';
import { MAX_FILE_BYTES } from '@foliwake/release-formats/constants';

import { type Digest, digestBytes } from '../shared/canonical.js';

export type ReadCode = 'CONTENT_READ_FAILED' | 'CONTENT_FILE_TOO_LARGE' | 'CONTENT_ENCODING';
export type SourceRead = { code: ReadCode; message: string; text?: undefined } | { code?: undefined; text: string };

export const READ_FIXES: Readonly<Record<ReadCode, string>> = {
  CONTENT_READ_FAILED: 'Check that the file exists and is readable.',
  CONTENT_FILE_TOO_LARGE: 'Split the page into smaller pages.',
  CONTENT_ENCODING: 'Save the file as UTF-8.',
};

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

// Node's `code` of a caught error (ENOENT, …), when it has one.
function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
}

/** What a reading found besides the bytes: the problem that stopped it. */
type ReadProblem = Extract<SourceRead, { code: ReadCode }>;

const isProblem = (read: Buffer | ReadProblem): read is ReadProblem => !Buffer.isBuffer(read);

/** The bytes of a page file within the size limit, or why they are not read. */
async function readBytes(absoluteFile: string): Promise<Buffer | ReadProblem> {
  let info;
  try {
    info = await stat(absoluteFile);
  } catch (error) {
    return { code: 'CONTENT_READ_FAILED', message: `The file cannot be read (${errorCode(error) ?? 'error'}).` };
  }
  if (!info.isFile()) return { code: 'CONTENT_READ_FAILED', message: 'The path is not a regular file.' };
  if (info.size > MAX_FILE_BYTES) {
    const told = `The file is ${info.size} bytes; the limit is ${MAX_FILE_BYTES} bytes (1 MiB).`;
    return { code: 'CONTENT_FILE_TOO_LARGE', message: told };
  }
  let buffer: Buffer;
  try {
    buffer = await readFile(absoluteFile);
  } catch (error) {
    return { code: 'CONTENT_READ_FAILED', message: `The file cannot be read (${errorCode(error) ?? 'error'}).` };
  }
  if (buffer.length > MAX_FILE_BYTES) {
    return { code: 'CONTENT_FILE_TOO_LARGE', message: `The file is over ${MAX_FILE_BYTES} bytes (1 MiB).` };
  }
  return buffer;
}

function decoded(buffer: Buffer): SourceRead {
  try {
    return { text: decoder.decode(buffer) }; // a leading BOM is removed
  } catch {
    return { code: 'CONTENT_ENCODING', message: 'The file is not valid UTF-8.' };
  }
}

export async function readSource(absoluteFile: string): Promise<SourceRead> {
  const bytes = await readBytes(absoluteFile);
  return isProblem(bytes) ? bytes : decoded(bytes);
}

/** readSource, with the digest of the bytes it read; null when none were read. */
export async function readSourceHashed(absoluteFile: string): Promise<{ read: SourceRead; digest: Digest | null }> {
  const bytes = await readBytes(absoluteFile);
  if (isProblem(bytes)) return { read: bytes, digest: null };
  return { read: decoded(bytes), digest: digestBytes(bytes) };
}
