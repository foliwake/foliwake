// Copies a folder as the pins of content do (the selected snapshots into a content root, a content root
// into a publication's pinned copy): names starting with `.`, links, sockets and devices are skipped.
// Files are cloned where the file system can (APFS, btrfs, XFS: a reflink, no bytes copied) and copied
// otherwise; up to BATCH entries of one folder at once (bounded: no EMFILE on a folder of thousands of images).
// linkTree reflinks or hard-links instead (F2, src/sources/objects.ts): only for trees nobody writes in place,
// a selected snapshot or a private pin; a working folder an author edits is always copied.
import { type Dirent, constants } from 'node:fs';
import { access, copyFile, link, mkdir, readdir } from 'node:fs/promises';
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

type Place = (from: string, to: string) => Promise<unknown>;
const cloneFile: Place = (from, to) => copyFile(from, to, constants.COPYFILE_FICLONE);

/** Places one file. A failed copy names both files, so the source is asked whether it was at fault. */
async function placeFile(from: string, to: string, place: Place): Promise<void> {
  try {
    await place(from, to);
  } catch (error) {
    await access(from, constants.R_OK).catch(unreadable);
    throw error;
  }
}

async function copyEntry(from: string, to: string, entry: Dirent, place: Place): Promise<void> {
  const source = path.join(from, entry.name);
  const target = path.join(to, entry.name);
  if (entry.isDirectory()) await walkTree(source, target, place);
  else if (entry.isFile()) await placeFile(source, target, place);
}

async function walkTree(from: string, to: string, place: Place): Promise<void> {
  await mkdir(to, { recursive: true });
  const entries = (await readdir(from, { withFileTypes: true }).catch(unreadable)).filter(
    (entry) => !entry.name.startsWith('.'),
  );
  const files = entries.filter((entry) => !entry.isDirectory());
  for (let i = 0; i < files.length; i += BATCH) {
    await Promise.all(files.slice(i, i + BATCH).map((entry) => copyEntry(from, to, entry, place)));
  }
  // Folders one after another: the bound holds however deep the tree is.
  for (const entry of entries.filter((e) => e.isDirectory())) await copyEntry(from, to, entry, place);
}

export function copyTree(from: string, to: string): Promise<void> {
  return walkTree(from, to, cloneFile);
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
export function linkTree(from: string, to: string): Promise<void> {
  return walkTree(from, to, cloneOrLink());
}
