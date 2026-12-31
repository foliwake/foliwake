// Reading a tree that others may change meanwhile, without ever leaving it. An entry is what it was listed as or it is
// an error: a file or folder that became a symbolic link is never followed, wherever on the way it stands. A folder is
// known by its identity (device and inode), taken when it was entered; a file is opened without following a link, and
// what was opened must be the file that lies in that same folder now.
import { type BigIntStats, constants } from 'node:fs';
import { type FileHandle, lstat, open, readdir } from 'node:fs/promises';
import path from 'node:path';

/** An entry is no longer what its folder listed; `code` in the words of the file system. */
export class ChangedEntry extends Error {
  constructor(readonly code: string) {
    super('it is not what it was when its folder was listed');
  }
}

/** A folder that was entered: its path, and what must be there whenever something in it is read. */
export interface EnteredFolder {
  path: string;
  identity: BigIntStats;
}

export interface OpenedFile {
  handle: FileHandle;
  info: BigIntStats;
}

/** Without following a link; O_NONBLOCK: a pipe in its place is refused and never waited for. */
const READ_ONLY = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
/** An editor that saves a file puts a new one in its place: opened again this often. */
const TRIES = 5;

const isSame = (a: BigIntStats, b: BigIntStats): boolean => a.ino === b.ino && a.dev === b.dev;

export async function enterFolder(folder: string): Promise<EnteredFolder> {
  const identity = await lstat(folder, { bigint: true });
  if (identity.isDirectory()) return { path: folder, identity };
  throw new ChangedEntry(identity.isSymbolicLink() ? 'ELOOP' : 'ENOTDIR');
}

/** Whether the folder is still the one that was entered: neither it nor one above it was replaced. */
async function isStillThere(folder: EnteredFolder): Promise<boolean> {
  return isSame((await enterFolder(folder.path)).identity, folder.identity);
}

/** The names of the files and folders in it, without hidden ones, links, sockets and devices. */
export async function listFolder(folder: EnteredFolder): Promise<{ files: string[]; folders: string[] }> {
  const entries = await readdir(folder.path, { withFileTypes: true });
  if (!(await isStillThere(folder))) throw new ChangedEntry('ESTALE');
  const files: string[] = [];
  const folders: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isFile()) files.push(entry.name);
    else if (entry.isDirectory()) folders.push(entry.name);
  }
  return { files, folders };
}

function refuseOtherTypes(info: BigIntStats): void {
  if (!info.isFile()) throw new ChangedEntry(info.isDirectory() ? 'EISDIR' : 'EINVAL');
}

/** The file opened; null when another one took its place meanwhile. */
async function openOnce(folder: EnteredFolder, file: string): Promise<OpenedFile | null> {
  const handle = await open(file, READ_ONLY);
  try {
    const info = await handle.stat({ bigint: true });
    refuseOtherTypes(info);
    const isInPlace = isSame(await lstat(file, { bigint: true }), info);
    if (isInPlace && (await isStillThere(folder))) return { handle, info };
  } catch (error) {
    await handle.close();
    throw error;
  }
  await handle.close();
  return null;
}

/** Opens a regular file of the folder; the caller closes it. */
export async function openFileOf(folder: EnteredFolder, name: string): Promise<OpenedFile> {
  for (let tries = 0; tries < TRIES; tries += 1) {
    const opened = await openOnce(folder, path.join(folder.path, name));
    if (opened !== null) return opened;
  }
  throw new ChangedEntry('ESTALE');
}

/** A path that names the open file itself and not its place in a folder; null where the system has none. */
export function pathOfOpened({ handle, info }: OpenedFile): string | null {
  if (process.platform === 'linux') return `/proc/self/fd/${handle.fd}`;
  return process.platform === 'darwin' ? `/.vol/${info.dev}/${info.ino}` : null;
}
