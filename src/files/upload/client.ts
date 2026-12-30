// The upload client of a computer with a disk, for `foliwake asset add` (slice 4d) and the tests: the upload itself is
// client-run.ts; here a file is read in ranges and hashed.
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';

import { isLargeStream } from '../check-format.js';
import { formatOf, kindForAny } from '../kinds.js';
import type { DeclaredUpload } from './batch-answers.js';
import type { UploadClientOptions } from './client-http.js';
import { type Uploaded, runUpload } from './client-run.js';

export { type Uploaded, batchCheck } from './client-run.js';

/** A file as the batch check declares it; `path`: where it is on disk, null when only the store may have it. */
export interface LocalFile extends DeclaredUpload {
  path: string | null;
}

async function readRange(path: string, offset: number, length: number): Promise<Buffer<ArrayBuffer>> {
  const handle = await open(path, 'r');
  try {
    const bytes = Buffer.alloc(length);
    const { bytesRead } = await handle.read(bytes, 0, length, offset);
    if (bytesRead !== length) throw new Error(`${path} changed: ${bytesRead} of ${length} bytes at ${offset}`);
    return bytes;
  } finally {
    await handle.close();
  }
}

const sha256Of = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function isLarge({ ext, bytes }: DeclaredUpload, over: number | undefined): boolean {
  const extension = `.${ext}`;
  const kind = kindForAny(extension);
  const format = kind && formatOf(kind, extension);
  return format !== null && isLargeStream(format, bytes, over);
}

/**
 * Uploads one file unless the server has it: batch check, then the whole body or its parts, then completion. A large
 * indexed file is then checked by the server; the upload ends when that accepted it.
 */
export function uploadFile(options: UploadClientOptions, { path, ...file }: LocalFile): Promise<Uploaded> {
  const isCheckedLater = (each: DeclaredUpload) => isLarge(each, options.largeOver);
  const read = path === null ? null : (offset: number, length: number) => readRange(path, offset, length);
  return runUpload({ ...options, sha256: sha256Of, isCheckedLater }, { ...file, name: path ?? file.sha256, read });
}
