// Writing a pointer file beside a real file (file-layer §4, §6.3), only after the server said its blob is `present`:
// the pointer is written whole under a temporary name in the same folder and renamed into place, so an interrupted
// command leaves either the old pointer or the new one, never a part of one and never one before its blob is stored.
// In a git working tree the real file's name is added to the `.gitignore` of its folder: the pointer is committed,
// the bytes are not.
import { appendFile, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { type Pointer, pointerBytes, pointerPathOf } from '../pointer.js';

/** Writes `<file>.ptr` for the blob; returns its path. */
export async function writePointerFile(file: string, pointer: Pointer): Promise<string> {
  const target = pointerPathOf(file);
  const temp = path.join(path.dirname(file), `.${path.basename(target)}.${process.pid}.${Date.now()}.tmp`);
  try {
    await writeFile(temp, pointerBytes(pointer), { flag: 'wx' });
    await rename(temp, target);
    return target;
  } finally {
    await rm(temp, { force: true });
  }
}

const exists = (file: string): Promise<boolean> =>
  stat(file).then(
    () => true,
    () => false,
  );

/** Whether `dir` is inside a git working tree (a `.git` folder or file in it or above it). */
async function inGitTree(dir: string): Promise<boolean> {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    if (await exists(path.join(at, '.git'))) return true;
    if (path.dirname(at) === at) return false;
  }
}

/** The line of a `.gitignore` that ignores exactly this file of its folder. */
const ignoreLineOf = (file: string): string => `/${path.basename(file).replace(/([*?[\]\\!#])/g, '\\$1')}`;

/** In a git working tree: ignores the real file in its folder's `.gitignore`; true when a line was added. */
export async function ignoreInGit(file: string): Promise<boolean> {
  const dir = path.dirname(path.resolve(file));
  if (!(await inGitTree(dir))) return false;
  const ignore = path.join(dir, '.gitignore');
  const line = ignoreLineOf(file);
  const text = await readFile(ignore, 'utf8').catch(() => '');
  if (text.split(/\r?\n/).includes(line)) return false;
  const separator = text === '' || text.endsWith('\n') ? '' : '\n';
  await appendFile(ignore, `${separator}${line}\n`);
  return true;
}
