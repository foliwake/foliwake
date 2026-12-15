// The files of a content folder as the CLI's file commands see them: regular files only, no hidden names (a name
// starting with "."), no symbolic links, folder-relative `/` paths, sorted. The same rule as a push from a project
// folder: what is not walked is never sent. Also where those commands may go (pathInProject), and how they write a
// file of the user: under a temporary name of their own first (withTemporary).
import { lstat, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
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

/** A folder or file that a command does not take: a link, or a place outside the project. */
export class FolderError extends Error {}

// Resolved first: with a slash at its end, a link would be looked up as the folder it points to.
async function refuseLink(root: string): Promise<void> {
  const info = await lstat(path.resolve(root));
  if (info.isSymbolicLink()) throw new FolderError(`${root} is a symbolic link; name the folder itself.`);
}

const isInside = (place: string, project: string): boolean => {
  const relative = path.relative(project, place);
  return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..';
};

// Where `resolved` is, `real` with every link followed. A link at its end keeps its name, whatever it points to, so
// that the command that reads it sees a link and refuses it.
async function placeOf(resolved: string, real: string): Promise<string> {
  const isLink = (await lstat(resolved)).isSymbolicLink();
  if (!isLink) return real;
  return path.join(await realpath(path.dirname(resolved)), path.basename(resolved));
}

/**
 * The one absolute path of `target`, read from `project`, for a command to use instead of `target`: no `..` and no
 * link above its last name is left in it, so whoever opens it or takes its folder gets the same file. `..` removes the
 * name before it, also when that is a link. Throws FolderError when the path, or what a link at its end points to, is
 * not in `project`.
 */
export async function pathInProject(target: string, project: string): Promise<string> {
  const root = await realpath(project);
  const resolved = path.resolve(root, target);
  const real = await realpath(resolved).catch(() => null);
  if (real === null) throw new FolderError(`${target} does not exist.`);
  const place = await placeOf(resolved, real);
  if (isInside(real, root) && isInside(place, root)) return place;
  throw new FolderError(`${target} is outside this folder; run the command in the project it belongs to.`);
}

/**
 * Runs `write` with the path of a file beside `target` that does not exist yet, to be moved or linked into place. It
 * is in a new folder that only this call uses, under a name nobody can foresee. That folder is all that is removed
 * afterwards, so a file another process made is never touched.
 */
export async function withTemporary<T>(target: string, write: (temporary: string) => Promise<T>): Promise<T> {
  const own = await mkdtemp(path.join(path.dirname(target), `.${path.basename(target)}.tmp-`));
  try {
    return await write(path.join(own, 'file'));
  } finally {
    await rm(own, { recursive: true, force: true });
  }
}

/** Every regular file below `root`, sorted by path; a `root` that is a symbolic link is refused. */
export async function folderFiles(root: string): Promise<FolderFile[]> {
  await refuseLink(root);
  const out: FolderFile[] = [];
  await walk(root, [], out);
  return out;
}
