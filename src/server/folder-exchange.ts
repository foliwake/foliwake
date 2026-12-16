// Exchanges everything a folder holds for new contents that were made ready beside it. The folder itself stays (it may
// be the mount point of a volume), so this cannot be one rename: it is one rename per entry, within one file system,
// and each step can be undone. The work folder `.foliwake-restore` inside the folder says how far it got:
//   new/       the new contents are being made ready; what lies in old/ was put aside
//   placing/   old/ is complete; the new contents move from here into the folder
//   neither    the exchange is done; only old/ waits to be deleted
// A process that is stopped half way leaves these folders, and `settleExchange` puts the old contents back.
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, rmdirSync, statSync } from 'node:fs';
import path from 'node:path';

export const WORK_FOLDER = '.foliwake-restore';

const placesOf = (folder: string) => {
  const work = path.join(folder, WORK_FOLDER);
  return { work, fresh: path.join(work, 'new'), placing: path.join(work, 'placing'), old: path.join(work, 'old') };
};

/** What the folder holds besides the work folder. */
export const entriesOf = (folder: string): string[] => readdirSync(folder).filter((name) => name !== WORK_FOLDER);

function moveAll(names: readonly string[], from: string, to: string): void {
  for (const name of names) renameSync(path.join(from, name), path.join(to, name));
}

/** The empty folder to make the new contents in, private to its owner; settleExchange removes it. */
export function beginExchange(folder: string): string {
  const { work, fresh, old } = placesOf(folder);
  for (const made of [work, fresh, old]) mkdirSync(made, { mode: 0o700 });
  return fresh;
}

/**
 * Puts the new contents in the place of the old ones; settleExchange then deletes the old ones. Throws with the old
 * contents and the folder's mode as they were when an entry cannot be moved.
 */
export function completeExchange(folder: string): void {
  const { fresh, placing, old } = placesOf(folder);
  const mode = statSync(folder).mode & 0o7777;
  try {
    moveAll(entriesOf(folder), folder, old);
    renameSync(fresh, placing);
    chmodSync(folder, 0o700); // closed before the first new file is in it
    moveAll(readdirSync(placing), placing, folder);
    rmdirSync(placing);
  } catch (error) {
    settleExchange(folder);
    chmodSync(folder, mode);
    throw error;
  }
}

/**
 * Ends an exchange: after a finished one it deletes the old contents, otherwise it puts them back, however far the
 * exchange got. Without an exchange it does nothing.
 */
export function settleExchange(folder: string): void {
  const { work, fresh, placing, old } = placesOf(folder);
  if (existsSync(placing)) {
    moveAll(entriesOf(folder), folder, placing);
    renameSync(placing, fresh);
  }
  if (existsSync(fresh) && existsSync(old)) moveAll(readdirSync(old), old, folder);
  rmSync(work, { recursive: true, force: true });
}
