// Reading a tree that others may change meanwhile, without ever leaving it. A folder is opened once, and everything in
// it is named through that opening and never through the path that led to it: `/proc/self/fd/<fd>/<name>` on Linux,
// `/.vol/<device>/<inode>/<name>` on macOS. Whatever is renamed or put in the place of a folder above, the names below
// stay those of the folder that was opened. The last name is opened without following a link, so an entry that became
// a symbolic link is an error (ELOOP) and never what it points at.
//
// Where the system has no such name for an open folder (another system, Linux without /proc, a volume of macOS that
// has no /.vol), the folder is named by its path: the last name is still never followed, a folder above it that is
// replaced meanwhile is (docs/engine-limits.md). Whether it has is asked once for a walk, at its root, and once more
// at the first folder of each further volume below it. After a yes nothing in the tree can choose the other way: a
// folder whose own name does not lead to it has changed (ESTALE), as one that was removed after it was opened.
import { type BigIntStats, constants } from 'node:fs';
import { type FileHandle, open, readdir, stat } from 'node:fs/promises';

/** An entry is not what its folder listed, or the tree is deeper than is read; `code` in the words of the system. */
export class ChangedEntry extends Error {
  constructor(readonly code: string) {
    super('it is not what it was when its folder was listed');
  }
}

/** An opened entry and what it is; the caller closes it. */
export interface OpenedEntry {
  handle: FileHandle;
  info: BigIntStats;
}

/** Whether the volumes of one walk name their open folders, by device: the answer of the first folder of each. */
type Named = Map<bigint, boolean>;

/** A folder to read from: `base` names what is in it, `depth` counts the folders open above it. */
export interface OpenFolder {
  base: string;
  depth: number;
  named: Named;
  close(): Promise<void>;
}

/** Folders below one another that are read; each is one open file while those below it are. */
export const MAX_DEPTH = 100;

/** Without following a link; O_NONBLOCK: a pipe in its place is refused and never waited for. */
const READ_ONLY = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

const isSame = (a: BigIntStats, b: BigIntStats): boolean => a.ino === b.ino && a.dev === b.dev;

/** A path that names the open file or folder itself and not its place in a folder; null where the system has none. */
export function pathOfOpened({ handle, info }: OpenedEntry): string | null {
  if (process.platform === 'linux') return `/proc/self/fd/${handle.fd}`;
  return process.platform === 'darwin' ? `/.vol/${info.dev}/${info.ino}` : null;
}

async function openEntry(pathname: string): Promise<OpenedEntry> {
  const handle = await open(pathname, READ_ONLY);
  try {
    return { handle, info: await handle.stat({ bigint: true }) };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Closes what is no entry of the kind that was listed, and says so. */
async function refuse(opened: OpenedEntry, code: string): Promise<never> {
  await opened.handle.close();
  throw new ChangedEntry(code);
}

/** Whether the name of the open folder leads to it: /proc is there, the volume knows its files by number. */
async function isNamedByItself(opened: OpenedEntry, name: string): Promise<boolean> {
  return stat(name, { bigint: true }).then(
    (info) => isSame(info, opened.info),
    () => false,
  );
}

/** The own name of an open folder; null where its volume has none. A name that fails later is a changed folder. */
async function ownNameOf(opened: OpenedEntry, named: Named): Promise<string | null> {
  const own = pathOfOpened(opened);
  const isNamed = named.get(opened.info.dev);
  if (own === null || isNamed === false) return null;
  const leads = await isNamedByItself(opened, own);
  if (isNamed === undefined) named.set(opened.info.dev, leads);
  if (isNamed === true && !leads) throw new ChangedEntry('ESTALE');
  return leads ? own : null;
}

/** The folder at `pathname`, held open and named by itself; read by its path where its volume has no such name. */
async function openFolderAt(pathname: string, depth: number, named: Named): Promise<OpenFolder> {
  if (depth > MAX_DEPTH) throw new ChangedEntry('ENAMETOOLONG');
  const opened = await openEntry(pathname);
  if (!opened.info.isDirectory()) return refuse(opened, 'ENOTDIR');
  const own = await ownNameOf(opened, named).catch(async (error: unknown) => {
    await opened.handle.close();
    throw error;
  });
  if (own !== null) return { base: own, depth, named, close: () => opened.handle.close() };
  await opened.handle.close();
  return { base: pathname, depth, named, close: async () => {} };
}

/** Opens the root of a tree; `pathname` itself is no link. The caller closes it. */
export const openFolder = (pathname: string): Promise<OpenFolder> => openFolderAt(pathname, 0, new Map());

/** Opens a folder of an open folder; the caller closes it. */
export const openFolderOf = (folder: OpenFolder, name: string): Promise<OpenFolder> =>
  openFolderAt(pathOf(folder, name), folder.depth + 1, folder.named);

/** The name of an entry through its open folder. */
export const pathOf = (folder: OpenFolder, name: string): string => `${folder.base}/${name}`;

/** The names of the files and folders in it, without hidden ones, links, sockets and devices. */
export async function listFolder(folder: OpenFolder): Promise<{ files: string[]; folders: string[] }> {
  const files: string[] = [];
  const folders: string[] = [];
  for (const entry of await readdir(folder.base, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isFile()) files.push(entry.name);
    else if (entry.isDirectory()) folders.push(entry.name);
  }
  return { files, folders };
}

/** Opens a regular file of the folder; the caller closes it. */
export async function openFileOf(folder: OpenFolder, name: string): Promise<OpenedEntry> {
  const opened = await openEntry(pathOf(folder, name));
  if (opened.info.isFile()) return opened;
  return refuse(opened, opened.info.isDirectory() ? 'EISDIR' : 'EINVAL');
}
