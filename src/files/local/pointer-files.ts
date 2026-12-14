// Writing a pointer file beside a real file (file-layer §4, §6.3), only after the server said its blob is `present`:
// the pointer is written whole under a temporary name in the same folder and renamed into place, so an interrupted
// command leaves either the old pointer or the new one, never a part of one and never one before its blob is stored.
// In a git working tree the real file's name is added to the `.gitignore` of its folder: the pointer is committed,
// the bytes are not.
import { constants } from 'node:fs';
import { lstat, open, rename, rm, stat, writeFile } from 'node:fs/promises';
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

/** Whether a file's name has a line break: such a file gets no pointer (its ignore rule would be two lines). */
export const hasLineBreak = (file: string): boolean => /[\r\n]/.test(path.basename(file));

/** The line of a `.gitignore` that ignores exactly this file of its folder. */
const ignoreLineOf = (file: string): string => `/${path.basename(file).replace(/([*?[\]\\!#])/g, '\\$1')}`;

const NO_FOLLOW_READ = constants.O_RDONLY | constants.O_NOFOLLOW;
const NO_FOLLOW_APPEND = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW;

/** A `.gitignore` the CLI may edit: a regular file or none; never a link or anything else. */
async function ignoreFileText(ignore: string): Promise<string> {
  const found = await lstat(ignore).catch(() => null);
  if (found === null) return '';
  if (!found.isFile()) throw new Error(`${ignore} is not a regular file; add the line to it yourself.`);
  const handle = await open(ignore, NO_FOLLOW_READ);
  try {
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

async function appendNoFollow(ignore: string, text: string): Promise<void> {
  const handle = await open(ignore, NO_FOLLOW_APPEND, 0o644);
  try {
    await handle.appendFile(text);
  } finally {
    await handle.close();
  }
}

/**
 * In a git working tree: ignores the real file in its folder's `.gitignore`; true when a line was added. The
 * `.gitignore` is never followed through a link, and a file name with a line break is refused (it would write two
 * rules).
 */
export async function ignoreInGit(file: string): Promise<boolean> {
  if (hasLineBreak(file)) throw new Error(`${file}: a file name with a line break cannot be ignored`);
  const dir = path.dirname(path.resolve(file));
  if (!(await inGitTree(dir))) return false;
  const ignore = path.join(dir, '.gitignore');
  const line = ignoreLineOf(file);
  const text = await ignoreFileText(ignore);
  if (text.split(/\r?\n/).includes(line)) return false;
  const separator = text === '' || text.endsWith('\n') ? '' : '\n';
  await appendNoFollow(ignore, `${separator}${line}\n`);
  return true;
}
