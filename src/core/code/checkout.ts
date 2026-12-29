// One user of a site's checkout at a time: a preview replaces it with the commit it brings; `code prepare`, a
// deploy and a branch preview fetch into it and capture from it; the server cleans it. Whoever comes second sees
// what the first one made, release 1 included.
import { access, constants, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';

import { PublishError } from '../../publish/errors.js';
import { runGit } from '../../publish/git-fetch.js';
import { FileLockBusy, withFileLock } from '../../shared/file-lock.js';
import { realPlace } from '../../sites/real-place.js';
import type { Site } from '../../sites/config.js';
import { refusal } from '../errors.js';
import type { CoreRuntime } from '../runtime.js';

const WAIT_MS = 120_000;
const CHECKOUT_BUSY = 'Other code of this site is being prepared; try again.';
const SETTINGS_CHANGED =
  "The site's code folder, repository or branch rules were changed in its settings meanwhile. Nothing was fetched; " +
  'start it again.';

/** What the work goes by: where the code is, and which branches it may come from. */
const CODE_SETTINGS = ['codeRoot', 'repository', 'deployBranch', 'buildPrefix'] as const;

/** What a lock needs to know of a site: its settings have both. */
export interface CheckoutOf {
  codeRoot: string;
  stateDir: string;
}

const isUnwritable = (error: unknown): boolean =>
  ['EACCES', 'EROFS', 'EPERM'].includes(String((error as NodeJS.ErrnoException).code));

/**
 * The lock of a checkout lies beside its folder, not in it (a preview replaces the folder), so everyone who uses the
 * folder takes the same one: sites that share it, other processes and containers. Beside a folder whose parent
 * cannot be written (a mounted one) there is no place, and nobody can replace such a folder: the site's own state then.
 */
async function checkoutLockOf({ codeRoot, stateDir }: CheckoutOf): Promise<string> {
  const folder = await realPlace(path.resolve(codeRoot));
  const parent = path.dirname(folder);
  const problem: unknown = await access(parent, constants.W_OK).then(
    () => null,
    (error: unknown) => error,
  );
  if (problem !== null && isUnwritable(problem)) return path.join(stateDir, 'checkout.lock');
  return path.join(parent, `.${path.basename(folder)}.checkout.lock`);
}

/** Runs `use` while nothing else reads or replaces the site's checkout. */
export async function withCheckout<T>(site: CheckoutOf, use: () => Promise<T>, waitMs = WAIT_MS): Promise<T> {
  try {
    return await withFileLock(await checkoutLockOf(site), use, { waitMs });
  } catch (error) {
    throw error instanceof FileLockBusy ? refusal('CHECKOUT_BUSY', 'busy', CHECKOUT_BUSY) : error;
  }
}

/**
 * The same for work that goes on with `site` as it was read before the wait: its folder is the one that is locked. The
 * work is refused when the settings name another folder, repository or branch by then.
 */
export function withSiteCheckout<T>(
  runtime: Pick<CoreRuntime, 'freshSiteSettings'>,
  site: Site,
  use: () => Promise<T>,
  waitMs = WAIT_MS,
): Promise<T> {
  const unchanged = async (): Promise<T> => {
    const now = await runtime.freshSiteSettings(site.id);
    const isSame = now !== null && CODE_SETTINGS.every((name) => now[name] === site[name]);
    if (!isSame) throw refusal('CODE_SETTINGS_CHANGED', 'conflict', SETTINGS_CHANGED);
    return use();
  };
  return withCheckout(site, unchanged, waitMs);
}

/** The same without waiting: rejects with FileLockBusy when the checkout is in use. */
export async function withFreeCheckout<T>(site: CheckoutOf, use: () => Promise<T>): Promise<T> {
  return withFileLock(await checkoutLockOf(site), use, { waitMs: 0 });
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
  const made = await runGit(codeRoot, ['init', '--quiet', '--initial-branch=main']);
  if (made.code === 0) return;
  throw new PublishError('CODE_FETCH_FAILED', `The code checkout could not be made: ${made.stderr.trim()}`);
}
