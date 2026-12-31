// A database file that only its owner may read: it holds accounts, sign-ins or the settings of sites.
import { chmodSync, closeSync, openSync } from 'node:fs';

const PRIVATE = 0o600;
const BESIDE = ['-wal', '-shm', '-journal'];

/** SQLite makes and removes these files by itself, also in another process and at this moment. */
function makePrivateIfThere(file: string): void {
  try {
    chmodSync(file, PRIVATE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/**
 * Makes the file 0600 before SQLite opens it; SQLite gives new files beside it the same mode. Existing ones, from an
 * older start or another umask, are repaired too.
 */
export function makePrivateDatabase(file: string): void {
  closeSync(openSync(file, 'a', PRIVATE));
  chmodSync(file, PRIVATE);
  for (const name of BESIDE) makePrivateIfThere(`${file}${name}`);
}
