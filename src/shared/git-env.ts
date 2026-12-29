// The environment of a Git command on a checkout. Git finds its repository by variables (GIT_DIR, GIT_WORK_TREE,
// GIT_OBJECT_DIRECTORY, …) and by looking in the folders above. Both could lead to another repository than the one
// meant: nothing that starts with GIT_ is inherited, and Git looks in `cwd` only, not above it.
import { realpathSync } from 'node:fs';
import path from 'node:path';

/** Git resolves links in `cwd`, so the folder above it is that of the real place. */
function folderAbove(cwd: string): string {
  try {
    return path.dirname(realpathSync(cwd));
  } catch {
    return path.dirname(path.resolve(cwd));
  }
}

/** For Git commands that ask which repository `cwd` belongs to: nothing inherited, but folders above are looked at. */
export function openGitEnv(): NodeJS.ProcessEnv {
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'));
  return { ...Object.fromEntries(inherited), GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', LC_ALL: 'C' };
}

/** For every other Git command: `cwd` is the checkout itself, or the command fails. */
export function gitEnv(cwd: string): NodeJS.ProcessEnv {
  return { ...openGitEnv(), GIT_CEILING_DIRECTORIES: folderAbove(cwd) };
}
