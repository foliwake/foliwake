import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** What git answers in the folder, without its last line end; null when it fails. */
export async function git(folder: string, ...words: string[]): Promise<string | null> {
  const options = { timeout: 60_000, maxBuffer: 64 * 1024 * 1024 };
  return run('git', ['-C', folder, ...words], options).then(
    ({ stdout }) => stdout.trimEnd(),
    () => null,
  );
}
