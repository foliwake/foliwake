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
  type OpenFolder,
  type OpenedEntry,
  listFolder,
  openFileOf,
  openFolder,
  openFolderOf,
  pathOf,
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
async function copiedBySystem(opened: OpenedEntry, to: string): Promise<boolean> {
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

/** Places one file of an open folder. */
type Place = (folder: OpenFolder, name: string, to: string) => Promise<void>;

/** Copies the file that was opened, whatever takes its name meanwhile. */
const copyOne: Place = async (folder, name, to) => {
  const opened = await openFileOf(folder, name).catch(sourceFailure);
  try {
    if (!(await copiedBySystem(opened, to))) await copyInSteps(opened.handle, to);
  } finally {
    await opened.handle.close();
  }
};

/** Where a walk is: the open folder, its copy, and its name in the whole tree (`''` or ending with `/`). */
interface Step {
  folder: OpenFolder;
  to: string;
  below: string;
}

/** Waits for every one, also after a failure: none still reads from a folder when its caller closes it. */
async function allEnded(placing: Promise<void>[]): Promise<void> {
  const failed = (await Promise.allSettled(placing)).find((one) => one.status === 'rejected');
  if (failed) throw failed.reason;
}

/** Places the files of one folder, BATCH at once, and adds them to `placed`. */
async function placeFiles({ folder, to, below }: Step, files: string[], place: Place, placed: string[]): Promise<void> {
  const placeOne = (name: string): Promise<void> => {
    placed.push(below + name);
    return place(folder, name, path.join(to, name));
  };
  for (let i = 0; i < files.length; i += BATCH) await allEnded(files.slice(i, i + BATCH).map(placeOne));
}

/** Places the tree below an open folder and adds every file to `placed`, relative to the whole tree. */
async function walkTree(step: Step, place: Place, placed: string[]): Promise<void> {
  await mkdir(step.to, { recursive: true });
  const { files, folders } = await listFolder(step.folder).catch(sourceFailure);
  await placeFiles(step, files, place, placed);
  // Folders one after another, each open only while it is walked: the bound holds however wide the tree is.
  for (const name of folders) {
    const folder = await openFolderOf(step.folder, name).catch(sourceFailure);
    try {
      await walkTree({ folder, to: path.join(step.to, name), below: `${step.below}${name}/` }, place, placed);
    } finally {
      await folder.close();
    }
  }
}

async function placeTree(from: string, to: string, place: Place): Promise<string[]> {
  const placed: string[] = [];
  const folder = await openFolder(from).catch(sourceFailure);
  try {
    await walkTree({ folder, to, below: '' }, place, placed);
  } finally {
    await folder.close();
  }
  return placed;
}

/**
 * Copies a tree that others may change meanwhile (source-tree.ts); `from` itself is no link. Its files as they were
 * listed, relative to it with `/`.
 */
export function copyTree(from: string, to: string): Promise<string[]> {
  return placeTree(from, to, copyOne);
}

/**
 * A place for one tree: a reflink where the file system makes one by this name (btrfs, XFS: as fast as a link, and an
 * independent file), else a hard link (ext4, and APFS, which refuses a clone by the name of an open folder: no bytes
 * copied). After the first refused reflink the rest of the tree goes straight to links. The name is followed as it
 * is, which is right only for a tree nobody writes. A file that can be neither is copied as copyTree copies it.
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
    return link(from, to);
  };
  return async (folder, name, to) => {
    try {
      await place(pathOf(folder, name), to);
    } catch (error) {
      const isTaken = codeOf(error) === 'EEXIST'; // a place that is never overwritten
      if (isTaken || isOutOfHandles(error)) throw error;
      await copyOne(folder, name, to);
    }
  };
}

/** copyTree without copying bytes: for a tree nobody writes in place (a selected snapshot, a private pin). */
export function linkTree(from: string, to: string): Promise<string[]> {
  return placeTree(from, to, cloneOrLink());
}
