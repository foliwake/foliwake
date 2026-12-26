// The git commit of a folder, for people who read a plan: what a plan is held to is the digest of the folder's content.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

const git = async (folder: string, ...words: string[]): Promise<string> =>
  (await run('git', ['-C', folder, ...words], { timeout: 30_000, maxBuffer: 64 * 1024 * 1024 })).stdout.trim();

/** `dirty`: the folder holds something the commit does not. Outside a repository, or without git: no commit. */
export async function gitState(folder: string): Promise<{ commit: string | null; dirty: boolean }> {
  try {
    const commit = await git(folder, 'rev-parse', 'HEAD');
    return { commit, dirty: (await git(folder, 'status', '--porcelain', '--', '.')) !== '' };
  } catch {
    return { commit: null, dirty: false };
  }
}
