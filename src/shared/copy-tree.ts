// Copies a folder as the pins of content do (the selected snapshots into a content root, a content root
// into a publication's pinned copy): names starting with `.`, links, sockets and devices are skipped.
// Files are cloned where the file system can (APFS, btrfs, XFS: a reflink, no bytes copied) and copied
// otherwise; up to BATCH entries of one folder at once (bounded: no EMFILE on a folder of thousands of images).
// linkTree reflinks or hard-links instead (F2, src/sources/objects.ts): only for trees nobody writes in place,
// a selected snapshot or a private pin; a working folder an author edits is always copied.
import { constants } from 'node:fs';
import { type FileHandle, copyFile, link, mkdir, open, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';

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

class NoLongerAFile extends Error {
  constructor(readonly code: string) {
    super('it was a file when its folder was listed');
  }
}

/** Opens a source file. Asked what it is first: a folder has no bytes, and a pipe would wait for a writer. */
async function openSource(from: string): Promise<FileHandle> {
  const info = await stat(from);
  if (!info.isFile()) throw new NoLongerAFile(info.isDirectory() ? 'EISDIR' : 'EINVAL');
  return open(from, 'r');
}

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

/**
 * The second try at a file whose copy failed: the error of the first named both files and not which was at fault. Read
 * and written as two steps, each failure has its side; when both work, the file is copied after all.
 */
async function copyInSteps(from: string, to: string): Promise<void> {
  const source = await openSource(from).catch(sourceFailure);
  try {
    await rm(to, { force: true }); // what the first try may have left
    const target = await open(to, 'wx');
    try {
      await copyBytes(source, target);
    } finally {
      await target.close();
    }
  } finally {
    await source.close();
  }
}

type Place = (from: string, to: string) => Promise<unknown>;
const cloneFile: Place = (from, to) => copyFile(from, to, constants.COPYFILE_FICLONE);

/** Places one file. A failure is the source's (UnreadableTree) or, as it is, the one of the copy. */
async function placeFile(from: string, to: string, place: Place): Promise<void> {
  try {
    await place(from, to);
  } catch (error) {
    const isTaken = codeOf(error) === 'EEXIST'; // a place that is never overwritten
    if (isTaken || isOutOfHandles(error)) throw error;
    await copyInSteps(from, to);
  }
}

/** What a folder has to copy: the names of its files and of its folders. */
async function listFolder(folder: string): Promise<{ files: string[]; folders: string[] }> {
  const files: string[] = [];
  const folders: string[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true }).catch(sourceFailure)) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isDirectory()) folders.push(entry.name);
    else if (entry.isFile()) files.push(entry.name);
  }
  return { files, folders };
}

/** Places the tree and adds every file to `placed`, relative to the whole tree (`below`: this folder in it). */
async function walkTree(from: string, to: string, place: Place, placed: string[], below = ''): Promise<void> {
  await mkdir(to, { recursive: true });
  const { files, folders } = await listFolder(from);
  const placeOne = (name: string): Promise<void> => {
    placed.push(below + name);
    return placeFile(path.join(from, name), path.join(to, name), place);
  };
  for (let i = 0; i < files.length; i += BATCH) await Promise.all(files.slice(i, i + BATCH).map(placeOne));
  // Folders one after another: the bound holds however deep the tree is.
  for (const name of folders) {
    await walkTree(path.join(from, name), path.join(to, name), place, placed, `${below}${name}/`);
  }
}

async function placeTree(from: string, to: string, place: Place): Promise<string[]> {
  const placed: string[] = [];
  await walkTree(from, to, place, placed);
  return placed;
}

/** Copies the tree; its files as they were listed, relative to it with `/`. */
export function copyTree(from: string, to: string): Promise<string[]> {
  return placeTree(from, to, cloneFile);
}

/**
 * A place for one tree: a reflink where the file system has them (APFS, btrfs, XFS: as fast as a link, and an
 * independent file), else a hard link (ext4: no bytes copied), else a copy. After the first refused reflink the
 * rest of the tree goes straight to links.
 */
function cloneOrLink(): Place {
  let reflinks = true;
  return async (from, to) => {
    if (reflinks) {
      try {
        return await copyFile(from, to, constants.COPYFILE_FICLONE_FORCE);
      } catch (error) {
        if ((error as { code?: string }).code === 'ENOENT') throw error;
        reflinks = false;
      }
    }
    return linkOrCopy(from, to);
  };
}

/** copyTree without copying bytes: for a tree nobody writes in place (a selected snapshot, a private pin). */
export function linkTree(from: string, to: string): Promise<string[]> {
  return placeTree(from, to, cloneOrLink());
}
