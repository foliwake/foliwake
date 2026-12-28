// How much disk space each group of source snapshots holds, for the report of `foliwake source gc`. Snapshots share
// their files as hard links (objects.ts), so a file counts once: for the first group, in the order given, that has
// it. The groups then add up to what is on the disk, and the last one (what goes) holds only what nothing else does.
import type { Dirent } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

export interface SnapshotGroup {
  name: string;
  folders: readonly string[];
}

/** Every file under `folder`; none when it does not exist. */
export async function* filesUnder(folder: string): AsyncGenerator<string> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => [] as Dirent[]);
  for (const entry of entries) {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) yield* filesUnder(full);
    else if (entry.isFile()) yield full;
  }
}

/** The bytes of the files of `folders` that are not in `seen` yet (by inode), which gains them. */
async function bytesOf(folders: readonly string[], seen: Set<number>): Promise<number> {
  let bytes = 0;
  for (const folder of folders) {
    for await (const file of filesUnder(folder)) {
      const { ino, size } = await stat(file);
      if (seen.has(ino)) continue;
      seen.add(ino);
      bytes += size;
    }
  }
  return bytes;
}

/** Objects that nothing links any more: an earlier cleanup stopped before it removed them. */
async function strayBytes(objects: string, seen: ReadonlySet<number>): Promise<number> {
  let bytes = 0;
  for await (const file of filesUnder(objects)) {
    const { ino, size, nlink } = await stat(file);
    if (nlink === 1 && !seen.has(ino)) bytes += size;
  }
  return bytes;
}

/** Group name → its bytes; the last group also has the objects that nothing links. */
export async function groupBytes(groups: readonly SnapshotGroup[], objects: string): Promise<Record<string, number>> {
  const seen = new Set<number>();
  const bytes: Record<string, number> = {};
  for (const { name, folders } of groups) bytes[name] = await bytesOf(folders, seen);
  const last = groups.at(-1);
  if (last) bytes[last.name] = (bytes[last.name] ?? 0) + (await strayBytes(objects, seen));
  return bytes;
}
