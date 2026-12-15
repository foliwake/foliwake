// One user of a site's checkout at a time: a preview replaces it with the commit it brings, and `code prepare`
// fetches into it and captures from it. Whoever comes second sees what the first one made, release 1 included.
import path from 'node:path';

import { FileLockBusy, withFileLock } from '../../shared/file-lock.js';
import { refusal } from '../errors.js';

const WAIT_MS = 120_000;
const CHECKOUT_BUSY = 'Other code of this site is being prepared; try again.';

/** Runs `use` while nothing else of this installation reads or replaces the site's checkout. */
export async function withCheckout<T>(stateDir: string, use: () => Promise<T>): Promise<T> {
  try {
    return await withFileLock(path.join(stateDir, 'checkout.lock'), use, { waitMs: WAIT_MS });
  } catch (error) {
    throw error instanceof FileLockBusy ? refusal('CHECKOUT_BUSY', 'busy', CHECKOUT_BUSY) : error;
  }
}
