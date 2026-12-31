// The data files of a local-markdown page (only when readPage is told `dataExtensions`), in the order and with the
// companion handling of plugin-helpers `dataMediaFiles`, shared with every other source. Written against the plugin
// helpers only, like the rest of the plugin.
import { lstat, open, readFile } from 'node:fs/promises';
import path from 'node:path';

import type { MediaReference, ReadPageRequest } from '../plugin-api.js';
import { dataMaxBytesOf, dataMediaFiles } from '../plugin-helpers.js';
import type { EntryPlace } from './entries.js';

export interface DataScan extends EntryPlace {
  /** Media handles this scan issued (folder-relative paths). */
  handles: Set<string>;
}

/** What is at exactly a path: a regular file, a link, another non-folder entry, or null (nothing, a folder). */
type ExactEntry = (place: EntryPlace, relative: string) => Promise<'file' | 'link' | 'other' | null>;

/** The media references of the page's data files, in the order the engine accepts them. */
export async function dataMedia(
  scan: DataScan,
  request: ReadPageRequest,
  page: { bytes: Uint8Array; file: string },
  exactEntry: ExactEntry,
  reserved: readonly string[] = [],
) {
  // Collection inputs (SessionContext `tableFiles`) are never offered as a page's data file.
  const options = {
    dataExtensions: request.dataExtensions ?? null,
    authoringDefault: request.authoringDefault ?? null,
    reserved,
  };
  const access = {
    // A link or another non-regular entry is offered too, never followed: readMedia refuses it (as git-markdown).
    exists: async (relative: string) => (await exactEntry(scan, relative)) !== null,
    readRecord: (record: string) => readRecord(scan.root, record),
  };
  const files = await dataMediaFiles(page.bytes, page.file, options, access);
  const origin = { kind: 'file' as const, file: page.file, line: 1, column: 1 };
  return files.map((file): MediaReference => {
    scan.handles.add(file.path);
    return { name: file.name, handle: file.path, origin };
  });
}

// The bytes of a regular companion record within its size limit; null when it is larger or not a regular file
// (a link is never followed; readMedia refuses it).
async function readRecord(root: string, record: string): Promise<Uint8Array | null> {
  const file = path.join(root, ...record.split('/'));
  const info = await lstat(file);
  if (!info.isFile() || info.size > (dataMaxBytesOf(record) ?? 0)) return null;
  return readFile(file);
}

/**
 * The file's bytes within its limit: read in pieces up to one byte past the limit and never more, whatever its size
 * now is (a pointer: 1 KiB), so a file that grew after its stat is refused too.
 */
export async function readWithin(
  media: { file: string; handle: string; size: number },
  limitOf: (handle: string, maxMediaBytes: number) => { code: string; bytes: number },
  op: { limits: { maxMediaBytes: number } },
) {
  const limit = limitOf(media.handle, op.limits.maxMediaBytes);
  const tooLarge = (size: number) => ({
    code: limit.code,
    message: `${media.handle} has ${size} bytes (limit ${limit.bytes})`,
  });
  if (media.size > limit.bytes) return tooLarge(media.size);
  const bytes = await readAtMost(media.file, limit.bytes + 1);
  return bytes.byteLength <= limit.bytes ? { bytes } : tooLarge(bytes.byteLength);
}

/** At most `bound` bytes of the file, read in pieces until its end or the bound. */
async function readAtMost(file: string, bound: number): Promise<Buffer> {
  const handle = await open(file, 'r');
  try {
    const pieces: Buffer[] = [];
    let total = 0;
    while (total < bound) {
      const piece = Buffer.alloc(Math.min(1024 * 1024, bound - total));
      const { bytesRead } = await handle.read(piece, 0, piece.length, total);
      if (bytesRead === 0) break;
      pieces.push(piece.subarray(0, bytesRead));
      total += bytesRead;
    }
    return Buffer.concat(pieces, total);
  } finally {
    await handle.close();
  }
}
