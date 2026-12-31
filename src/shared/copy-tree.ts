// Copies a folder as the pins of content do (the selected snapshots into a content root, a content root
// into a publication's pinned copy): names starting with `.`, links, sockets and devices are skipped.
// Files are cloned where the file system can (APFS, btrfs, XFS: a reflink, no bytes copied) and copied
// otherwise; up to BATCH entries of one folder at once (bounded: no EMFILE on a folder of thousands of images).
// linkTree reflinks or hard-links instead (F2, src/sources/objects.ts): only for trees nobody writes in place,
// a selected snapshot or a private pin; a working folder an author edits is always copied.
import { constants } from 'node:fs';
import { type FileHandle, copyFile, link, mkdir, open, rm } from 'node:fs/promises';
import path from 'node:path';

import {
  type EnteredFolder,
  type OpenedFile,
  enterFolder,
  listFolder,
  openFileOf,
  pathOfOpened,
} from './source-tree.js';

const BATCH = 16;
/** Errors after which a link is replaced by a copy (another file system, links refused). */
const NO_LINK = new Set(['EXDEV', 'EPERM', 'EMLINK', 'ENOTSUP', 'EOPNOTSUPP', 'EACCES']);

/** `to` as a hard link of `from` (copied where a link is impossible). `to` must not exist. */
export async function linkOrCopy(from: string, to: string): Promise<'link' | 'copy'> {
  try {
    await link(from, to);
    return 'link';
  } catch (error) {
    if (!NO_LINK.has((error as { code?: string }).code ?? '')) throw error;
    await copyFile(from, to, constants.COPYFILE_FICLONE);
    return 'copy';
  }
}

/**
 * A file or folder of the copied tree is gone or cannot be read. The message names no path (it may leave this
 * computer); `cause` is the file system's own error. What goes wrong on the side of the copy is never this.
 */
export class UnreadableTree extends Error {
  constructor(
    readonly code: string,
    cause: unknown,
  ) {
    super(`a file or folder could not be read while its tree was copied (${code})`, { cause });
    this.name = 'UnreadableTree';
  }
}

const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException | null)?.code ?? 'error';

function unreadable(error: unknown): never {
  throw new UnreadableTree(codeOf(error), error);
}

const NO_HANDLES = new Set(['EMFILE', 'ENFILE']);
const CHUNK_BYTES = 1024 * 1024;

/** The process or the system has no file handles left: no file and no folder is at fault, wherever it shows. */
export const isOutOfHandles = (error: unknown): boolean => NO_HANDLES.has(codeOf(error));

/** A failure on the side of the source. */
function sourceFailure(error: unknown): never {
  if (isOutOfHandles(error)) throw error;
  return unreadable(error);
}

async function copyBytes(source: FileHandle, target: FileHandle): Promise<void> {
  const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
  for (;;) {
    const { bytesRead } = await source.read(chunk, 0, CHUNK_BYTES).catch(sourceFailure);
    if (bytesRead === 0) return;
    for (let written = 0; written < bytesRead;) {
      written += (await target.write(chunk, written, bytesRead - written)).bytesWritten;
    }
  }
}

/** Whether the system copied (or cloned) the open file by itself. */
async function copiedBySystem(opened: OpenedFile, to: string): Promise<boolean> {
  const from = pathOfOpened(opened);
  if (from === null) return false;
  try {
    await copyFile(from, to, constants.COPYFILE_FICLONE);
    return true;
  } catch (error) {
    if (isOutOfHandles(error)) throw error;
    return false;
  }
}

/** Read and written as two steps, each failure has its side: the error of a copy names both files and not which. */
async function copyInSteps(source: FileHandle, to: string): Promise<void> {
  await rm(to, { force: true }); // what the first try may have left
  const target = await open(to, 'wx');
  try {
    await copyBytes(source, target);
  } finally {
    await target.close();
  }
}

/** Places one file of a folder that was entered. */
type Place = (folder: EnteredFolder, name: string, to: string) => Promise<void>;

/** Copies the file that was opened, whatever takes its name meanwhile. */
const copyOne: Place = async (folder, name, to) => {
  const opened = await openFileOf(folder, name).catch(sourceFailure);
  try {
    if (!(await copiedBySystem(opened, to))) await copyInSteps(opened.handle, to);
  } finally {
    await opened.handle.close();
  }
};

async function walkTree(from: string, to: string, place: Place): Promise<void> {
  await mkdir(to, { recursive: true });
  const folder = await enterFolder(from).catch(sourceFailure);
  const { files, folders } = await listFolder(folder).catch(sourceFailure);
  for (let i = 0; i < files.length; i += BATCH) {
    await Promise.all(files.slice(i, i + BATCH).map((name) => place(folder, name, path.join(to, name))));
  }
  // Folders one after another: the bound holds however deep the tree is.
  for (const name of folders) await walkTree(path.join(from, name), path.join(to, name), place);
}

/** Copies a tree that others may change meanwhile (source-tree.ts); `from` itself is no link. */
export function copyTree(from: string, to: string): Promise<void> {
  return walkTree(from, to, copyOne);
}

/**
 * A place for one tree: a reflink where the file system has them (btrfs, XFS: as fast as a link, and an independent
 * file), else a hard link (ext4: no bytes copied), else a copy. After the first refused reflink the rest of the tree
 * goes straight to links.
 */
function cloneOrLink(): Place {
  let reflinks = true;
  const place = async (from: string, to: string): Promise<unknown> => {
    if (reflinks) {
      try {
        return await copyFile(from, to, constants.COPYFILE_FICLONE_FORCE);
      } catch (error) {
        if (codeOf(error) === 'ENOENT') throw error;
        reflinks = false;
      }
    }
    return linkOrCopy(from, to);
  };
  return async (folder, name, to) => {
    try {
      await place(path.join(folder.path, name), to);
    } catch (error) {
      const isTaken = codeOf(error) === 'EEXIST'; // a place that is never overwritten
      if (isTaken || isOutOfHandles(error)) throw error;
      await copyOne(folder, name, to);
    }
  };
}

/** copyTree without copying bytes: for a tree nobody writes in place (a selected snapshot, a private pin). */
export function linkTree(from: string, to: string): Promise<void> {
  return walkTree(from, to, cloneOrLink());
}
