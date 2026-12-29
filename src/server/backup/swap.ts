// A restore puts its data in place of the present data. The new data is unpacked and checked in `.restore/new`, in the
// data folder itself: that may be the mount point of a volume, which cannot be renamed, and beside it is another disk.
// Until `.restore/swap.json` is there, nothing of the present data is touched. From then on the swap is decided:
// whoever meets the file finishes it, whatever stopped the restore. The old data is deleted last.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';

import { publishFile } from '../../shared/publish-file.js';
import { PRIVATE_FOLDER, RESTORE, isToolEntry } from './data-files.js';
import { giveToOwnerOf } from './owner.js';

const isThere = (file: string): boolean => lstatSync(file, { throwIfNoEntry: false }) !== undefined;

const placesOf = (dataDir: string) => {
  const folder = path.join(dataDir, RESTORE);
  return {
    folder,
    fresh: path.join(folder, 'new'),
    old: path.join(folder, 'old'),
    decision: path.join(folder, 'swap.json'),
  };
};

/** The entries of the folder that are data: a restore replaces them. */
export const dataEntries = (dataDir: string): string[] => readdirSync(dataDir).filter((name) => !isToolEntry(name));

/** Whether a restore was stopped before it changed the present data. */
export function isRestoreUnfinished(dataDir: string): boolean {
  const { fresh, decision } = placesOf(dataDir);
  return isThere(fresh) && !existsSync(decision);
}

/** Moves each entry that is still in `from`; one that is not was moved before the swap was stopped. */
function moveAll(names: readonly string[], from: string, to: string): void {
  for (const name of names) {
    if (isThere(path.join(from, name)) && !isThere(path.join(to, name))) {
      renameSync(path.join(from, name), path.join(to, name));
    }
  }
}

/**
 * Finishes a swap that was decided; the data is whole afterwards. What a restore left that was stopped before stays: it
 * is no data, and may belong to a user whose files this process cannot delete.
 */
export function finishSwap(dataDir: string): void {
  const { folder, fresh, old, decision } = placesOf(dataDir);
  if (!existsSync(decision)) return;
  const { oldEntries, newEntries } = JSON.parse(readFileSync(decision, 'utf8')) as Record<string, string[]>;
  moveAll(oldEntries!, dataDir, old);
  moveAll(newEntries!, fresh, dataDir);
  rmSync(decision);
  rmSync(folder, { recursive: true, force: true });
}

/** For the next restore: finishes a swap, or removes what a stopped restore left. */
export function settleRestore(dataDir: string): void {
  finishSwap(dataDir);
  rmSync(placesOf(dataDir).folder, { recursive: true, force: true });
}

/** An empty private folder for the new data. */
export function newDataFolder(dataDir: string): string {
  const { folder, fresh, old } = placesOf(dataDir);
  mkdirSync(folder, { mode: PRIVATE_FOLDER });
  mkdirSync(fresh, { mode: PRIVATE_FOLDER });
  mkdirSync(old, { mode: PRIVATE_FOLDER });
  giveToOwnerOf(dataDir, folder); // a server that finishes the swap, or a later restore, may run as another user
  return fresh;
}

/** Puts the new data, whole and checked, in place of the present data. */
export function swapIn(dataDir: string): void {
  const { folder, fresh, decision } = placesOf(dataDir);
  const entries = { oldEntries: dataEntries(dataDir), newEntries: readdirSync(fresh) };
  publishFile(decision, `${JSON.stringify(entries)}\n`);
  giveToOwnerOf(folder, decision);
  finishSwap(dataDir);
}
