// Writing a pointer file beside a real file (file-layer §4, §6.3), only after the server said its blob is `present`:
// the pointer is written whole under a temporary name in the same folder and renamed into place, so an interrupted
// command leaves either the old pointer or the new one, never a part of one and never one before its blob is stored.
// In a git working tree the real file's name is added to the `.gitignore` of its folder, unless git ignores it already:
// the pointer is committed, the bytes are not.
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { type Pointer, pointerBytes, pointerPathOf } from '../pointer.js';
import { withTemporary } from './folder.js';

/** Writes `<file>.ptr` for the blob; returns its path. */
export async function writePointerFile(file: string, pointer: Pointer): Promise<string> {
  const target = pointerPathOf(file);
  return withTemporary(target, async (temporary) => {
    await writeFile(temporary, pointerBytes(pointer), { flag: 'wx' });
    await rename(temporary, target);
    return target;
  });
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

const GIT_TIMEOUT_MS = 10_000;
// The index is left alone, and no program that the repository names runs.
const CHECK_IGNORE = ['-c', 'core.fsmonitor=false', 'check-ignore', '--quiet', '--no-index'];

/**
 * Whether a rule git knows covers the file already: a `.gitignore` here or above, `info/exclude`, or the user's own
 * excludes. Null when git cannot tell (not installed, not a repository it can read, no answer in time).
 */
function isIgnoredByGit(dir: string, name: string): Promise<boolean | null> {
  const options = { cwd: dir, timeout: GIT_TIMEOUT_MS };
  return new Promise((resolve) => {
    // After `./` a name that starts with `:` or `-` is a name, not an instruction to git.
    execFile('git', [...CHECK_IGNORE, '--', `./${name}`], options, (error) => {
      if (error === null) resolve(true);
      else resolve(error.code === 1 ? false : null);
    });
  });
}

/**
 * In a git working tree: ignores the real file in its folder's `.gitignore`, unless git ignores it already; true when
 * a line was added. The `.gitignore` is never followed through a link, and a file name with a line break is refused
 * (it would write two rules).
 */
export async function ignoreInGit(file: string): Promise<boolean> {
  if (hasLineBreak(file)) throw new Error(`${file}: a file name with a line break cannot be ignored`);
  const dir = path.dirname(path.resolve(file));
  if (!(await inGitTree(dir))) return false;
  const isIgnored = await isIgnoredByGit(dir, path.basename(file));
  if (isIgnored) return false;
  const ignore = path.join(dir, '.gitignore');
  const line = ignoreLineOf(file);
  const text = await ignoreFileText(ignore);
  // Git's answer counts: its own line may be there and taken back by a later rule. Then it is added again, at the end.
  const hasLine = text.split(/\r?\n/).includes(line);
  if (isIgnored === null && hasLine) return false;
  const separator = text === '' || text.endsWith('\n') ? '' : '\n';
  await appendNoFollow(ignore, `${separator}${line}\n`);
  return true;
}
