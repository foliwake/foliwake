// Folders that are read where they are. An operation's private folder (pins.ts) holds a symbolic link to a folder
// nobody changes, a selected snapshot, in the place of a link for each of its files. Every path below the private
// folder stays what it was, and nothing is copied, linked or removed for a file.
//
// Only a link this process made is followed. It remembers them here, as pins.ts remembers its locks: a link that
// somebody put into content is still a link out of the content folder and is refused (content/local-path.ts). A
// listing of pages enters a mount as the folder it stands for (content/site.ts); a copy of a tree never does.
//
// What keeps the folder behind a mount is not the mount: a snapshot stays while it is selected, while an operation
// that has not finished names it, and for a week after another one was selected (sources/snapshot-gc.ts).
import { realpath, symlink } from 'node:fs/promises';
import path from 'node:path';

import { UnreadableTree, isOutOfHandles } from './copy-tree.js';

/** The mounts of this process: the link → the real folder it leads to. */
const mounted = new Map<string, string>();

/** A folder that is gone or cannot be reached is told as the copy of a tree tells it (copy-tree.ts). */
function unreadable(error: unknown): never {
  if (isOutOfHandles(error)) throw error;
  throw new UnreadableTree((error as NodeJS.ErrnoException).code ?? 'error', error);
}

/**
 * Makes `link` the folder `folder`, read where it is. `link` must not exist; its folder is private to the caller and
 * is there. The link is relative: it stays right when the state folder is moved, and a backup that runs meanwhile
 * keeps it as a link inside the folder (server/backup/data-files.ts), where an absolute one stops the backup.
 */
export async function mountFolder(folder: string, link: string): Promise<void> {
  const real = await realpath(folder).catch(unreadable);
  const from = await realpath(path.dirname(link));
  await symlink(path.relative(from, real), link, 'dir');
  mounted.set(path.resolve(link), real);
}

/** The mounts at or below `dir`. */
function mountsBelow(dir: string): string[] {
  const top = path.resolve(dir);
  return [...mounted.keys()].filter((link) => link === top || link.startsWith(top + path.sep));
}

/** Forgets the mounts at or below `dir`, which is being removed. */
export function forgetMounts(dir: string): void {
  for (const link of mountsBelow(dir)) mounted.delete(link);
}

/** Whether this process mounted a folder at or below `dir`: then `dir` is in a private folder of an operation. */
export const hasMounts = (dir: string): boolean => mountsBelow(dir).length > 0;

/** The real folder behind `link` when this process mounted it there. */
export const mountedAt = (link: string): string | undefined => mounted.get(path.resolve(link));

/**
 * The real folder a file below `root` must lie in: the mount that `root` or its first folder is, else `root` itself
 * with its links resolved. Null when `root` cannot be resolved.
 */
export async function realRootOf(root: string, segments: readonly string[]): Promise<string | null> {
  const first = segments.length > 1 ? mountedAt(path.join(root, segments[0]!)) : undefined;
  return first ?? mountedAt(root) ?? (await realpath(root).catch(() => null));
}
