// One user of a site's checkout at a time: a preview replaces it with the commit it brings; `code prepare`, a
// deploy and a branch preview fetch into it and capture from it; the server cleans it. Whoever comes second sees
// what the first one made, release 1 included.
import { mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';

import { PublishError } from '../../publish/errors.js';
import { quietEnv, runGit } from '../../publish/git-fetch.js';
import { FileLockBusy, withFileLock } from '../../shared/file-lock.js';
import { refusal } from '../errors.js';

const WAIT_MS = 120_000;
const CHECKOUT_BUSY = 'Other code of this site is being prepared; try again.';

const checkoutLockOf = (stateDir: string): string => path.join(stateDir, 'checkout.lock');

/** Runs `use` while nothing else of this installation reads or replaces the site's checkout. */
export async function withCheckout<T>(stateDir: string, use: () => Promise<T>, waitMs = WAIT_MS): Promise<T> {
  try {
    return await withFileLock(checkoutLockOf(stateDir), use, { waitMs });
  } catch (error) {
    throw error instanceof FileLockBusy ? refusal('CHECKOUT_BUSY', 'busy', CHECKOUT_BUSY) : error;
  }
}

/** The same without waiting: rejects with FileLockBusy when the checkout is in use. */
export function withFreeCheckout<T>(stateDir: string, use: () => Promise<T>): Promise<T> {
  return withFileLock(checkoutLockOf(stateDir), use, { waitMs: 0 });
}

/** The names in the folder; none when there is no folder. */
async function namesIn(folder: string): Promise<string[]> {
  try {
    return await readdir(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/**
 * An empty repository where the checkout is missing (deleted, or not in what was restored): the fetch that follows
 * brings the code from the site's repository. A folder with anything in it is left as it is.
 */
export async function makeMissingCheckout(codeRoot: string): Promise<void> {
  if ((await namesIn(codeRoot)).length > 0) return;
  await mkdir(codeRoot, { recursive: true });
  const made = await runGit(codeRoot, ['init', '--quiet', '--initial-branch=main'], quietEnv());
  if (made.code === 0) return;
  throw new PublishError('CODE_FETCH_FAILED', `The code checkout could not be made: ${made.stderr.trim()}`);
}
