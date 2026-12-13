// The data files of a local-markdown page (only when readPage is told `dataExtensions`), in the order and with the
// companion handling of plugin-helpers `dataMediaFiles`, shared with every other source. Written against the plugin
// helpers only, like the rest of the plugin.
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';

import type { MediaReference, ReadPageRequest } from '../plugin-api.js';
import { dataMaxBytesOf, dataMediaFiles } from '../plugin-helpers.js';

export interface DataScan {
  root: string;
  /** Media handles this scan issued (folder-relative paths). */
  handles: Set<string>;
}

/** What is at exactly a path: a regular file, a link, another non-folder entry, or null (nothing, a folder). */
type ExactEntry = (root: string, relative: string) => Promise<'file' | 'link' | 'other' | null>;

/** The media references of the page's data files, in the order the engine accepts them. */
export async function dataMedia(
  scan: DataScan,
  request: ReadPageRequest,
  page: { bytes: Uint8Array; file: string },
  exactEntry: ExactEntry,
) {
  const options = {
    dataExtensions: request.dataExtensions ?? null,
    authoringDefault: request.authoringDefault ?? null,
  };
  const access = {
    // A link or another non-regular entry is offered too, never followed: readMedia refuses it (as git-markdown).
    exists: async (relative: string) => (await exactEntry(scan.root, relative)) !== null,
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
