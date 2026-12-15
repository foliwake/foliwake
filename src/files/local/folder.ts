// The files of a content folder as the CLI's file commands see them: regular files only, no hidden names (a name
// starting with "."), no symbolic links, folder-relative `/` paths, sorted. The same rule as a push from a project
// folder: what is not walked is never sent.
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';

/** One file of a content folder. */
export interface FolderFile {
  /** Folder-relative, `/`-separated. */
  path: string;
  absolute: string;
  size: number;
}

const isHidden = (name: string): boolean => name.startsWith('.');

async function walk(dir: string, relative: string[], out: FolderFile[]): Promise<void> {
  for (const name of (await readdir(dir)).sort()) {
    if (isHidden(name)) continue;
    const absolute = path.join(dir, name);
    const info = await lstat(absolute);
    if (info.isDirectory()) await walk(absolute, [...relative, name], out);
    else if (info.isFile()) out.push({ path: [...relative, name].join('/'), absolute, size: info.size });
  }
}

/** Every regular file below `root`, sorted by path. */
export async function folderFiles(root: string): Promise<FolderFile[]> {
  const out: FolderFile[] = [];
  await walk(root, [], out);
  return out;
}
