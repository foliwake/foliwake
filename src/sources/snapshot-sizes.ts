// How much disk space each group of source snapshots holds, for the report of `foliwake source gc`. Snapshots share
// their files as hard links (objects.ts), so a file counts once: for the first group, in the order given, that has
// it. The last group is what goes: a file of it that something else still links (a running operation's pinned copy)
// is not counted, because removing the group frees nothing of it.
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

export interface SnapshotGroup {
  name: string;
  folders: readonly string[];
}

/** One file on the disk, whatever its names. */
interface FileUse {
  group: string;
  size: number;
  /** All its names, and those met here. */
  links: number;
  met: number;
}

/** The entries of `folder`; none when it does not exist. */
export async function entriesOf(folder: string) {
  return readdir(folder, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
}

/** Every file under `folder`; none when it does not exist. */
export async function* filesUnder(folder: string): AsyncGenerator<string> {
  for (const entry of await entriesOf(folder)) {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) yield* filesUnder(full);
    else if (entry.isFile()) yield full;
  }
}

/** What tells one file on the disk from another: an inode number alone repeats on another file system. */
export const fileKey = ({ dev, ino }: { dev: number; ino: number }): string => `${dev}:${ino}`;

/** The bytes of the files under `folder`, each file once; other folders may share some of them. */
export async function folderBytes(folder: string): Promise<number> {
  const sizes = new Map<string, number>();
  for await (const file of filesUnder(folder)) {
    const found = await stat(file);
    sizes.set(fileKey(found), found.size);
  }
  return [...sizes.values()].reduce((sum, size) => sum + size, 0);
}

async function meet(uses: Map<string, FileUse>, group: string, folder: string): Promise<void> {
  for await (const file of filesUnder(folder)) {
    const found = await stat(file);
    const use = uses.get(fileKey(found));
    if (use) use.met += 1;
    else uses.set(fileKey(found), { group, size: found.size, links: found.nlink, met: 1 });
  }
}

/** Group name → its bytes. `objects`: their folder; an object that no snapshot links counts for the last group. */
export async function groupBytes(groups: readonly SnapshotGroup[], objects: string): Promise<Record<string, number>> {
  const last = groups.at(-1)!.name;
  const uses = new Map<string, FileUse>();
  for (const { name, folders } of groups) for (const folder of folders) await meet(uses, name, folder);
  await meet(uses, last, objects);
  const bytes = Object.fromEntries(groups.map(({ name }) => [name, 0]));
  for (const { group, size, links, met } of uses.values()) {
    if (group !== last || links === met) bytes[group] = (bytes[group] ?? 0) + size;
  }
  return bytes;
}
