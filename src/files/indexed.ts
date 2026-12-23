// The `indexed` kind: an indexed file (`.fwix`, docs/contracts/indexed-file.md), many records sorted by key in one
// static file, read with byte ranges. A site names it in `files.allow`. The format package parses it; this module
// only says what is read, how much work a check may take and how a refusal reads.
//
// The head check reads the first 64 KiB: the header, the meta and the whole root index. It says nothing about the
// leaf pages and the blocks behind them, so it only refuses early. The whole check reads every page, block and
// payload, in pieces, and a file is accepted only after it (check-format.ts). It is synchronous work between two reads,
// up to seconds for a hostile block, so it runs on a check thread (check-pool/), never where requests are answered.
import { checkIndexedHead, IndexedFileError, OPEN_WINDOW, verifyIndexedFile } from '@foliwake/indexed-file';

import type { ByteReader } from './byte-reader.js';
import type { ByteSource } from './byte-source.js';
import { dataFormat, deliveryOf } from './formats.js';
import type { FileCheck, FileKind } from './kinds.js';
import { INDEXED_CEILING_BYTES, INDEXED_MAX_BYTES, megabytes, unpackedMaxOf } from './limits.js';

/** The records of a file unpack to more than a check reads. */
class UnpacksTooLarge extends Error {
  constructor(readonly maxUnpacked: number) {
    super(`more than ${maxUnpacked} bytes of records`);
  }
}

const REBUILD_FIX = 'Build the file again with `foliwake index build`; `foliwake index verify <file>` checks it.';
const UNPACKED_FIX = 'Split the data into several files, or leave out columns that the page does not read.';

// The format's refusals hold rules and places in the file, never a key or a value.
function refusal(error: unknown, label: string): FileCheck {
  if (error instanceof IndexedFileError) {
    const message = `${label} is not a valid indexed file (${error.code}): ${error.message}.`;
    return { ok: false, code: 'CONTENT_DATA_INVALID', message, fix: REBUILD_FIX };
  }
  if (error instanceof UnpacksTooLarge) {
    const message = `${label} unpacks to more than ${megabytes(error.maxUnpacked)} of records.`;
    return { ok: false, code: 'CONTENT_DATA_TOO_LARGE', message, fix: UNPACKED_FIX };
  }
  throw error; // a read that failed, not the file
}

function checkHead(read: ByteReader, label: string): FileCheck {
  try {
    checkIndexedHead(read.read(0, OPEN_WINDOW), read.size);
    return { ok: true };
  } catch (error) {
    return refusal(error, label);
  }
}

/** The check of a whole indexed file; `maxUnpacked` bounds the work a highly compressed file can ask for. */
export async function checkIndexedFile(
  source: ByteSource,
  label: string,
  maxUnpacked: number = unpackedMaxOf(source.size),
): Promise<FileCheck> {
  const read = async (offset: number, length: number) => {
    const bytes = new Uint8Array(length);
    await source.readInto(offset, bytes);
    return bytes;
  };
  const onProgress = (_blocks: number, recordBytes: number) => {
    if (recordBytes > maxUnpacked) throw new UnpacksTooLarge(maxUnpacked);
  };
  try {
    await verifyIndexedFile({ size: source.size, read }, { onProgress });
    return { ok: true };
  } catch (error) {
    return refusal(error, label);
  }
}

const fwix = dataFormat({
  ext: '.fwix',
  validate: 'stream',
  headBytes: OPEN_WINDOW,
  check: checkHead,
  checkWhole: (source, label) => checkIndexedFile(source, label),
});

export const indexedKind: FileKind = {
  id: 'indexed',
  formats: [fwix],
  maxBytes: INDEXED_MAX_BYTES,
  ceilingBytes: INDEXED_CEILING_BYTES,
  availability: 'allow',
  keyClass: 'media',
  delivery: deliveryOf('.fwix'),
  noun: 'an indexed file',
  tooLargeFix: 'Split the data into several files, or leave out columns that the page does not read.',
};
