// A restore puts its data in place of the present data. The new data is unpacked and checked in `.restore/new`, in the
// data folder itself: that may be the mount point of a volume, which cannot be renamed, and beside it is another disk.
// Until `.restore/swap.json` is there, nothing of the present data is touched. From then on the swap is decided:
// whoever meets the file finishes it, whatever stopped the restore. The old data is deleted last.
//
// An engine from before this knows nothing of `.restore`. Started on a swap that was stopped, it makes new files where
// some are missing. So the decision says which files are the old and the new ones; when something else has a place, or
// the old data was used since, nothing is moved or deleted, and the operator decides.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';

import { publishFile } from '../../shared/publish-file.js';
import { DataBackupError, PRIVATE_FOLDER, RESTORE, isThere, isToolEntry } from './data-files.js';
import { giveToOwnerOf } from './owner.js';

const placesOf = (dataDir: string) => {
  const folder = path.join(dataDir, RESTORE);
  return {
    folder,
    fresh: path.join(folder, 'new'),
    old: path.join(folder, 'old'),
    decision: path.join(folder, 'swap.json'),
  };
};

/** The entries directly in the data folder, by name. */
interface Decision {
  /** What each old entry was when the swap was decided: which file it is, and when it was changed last. */
  old: Record<string, string>;
  /** Which file each new entry is. A move within the volume keeps that. */
  new: Record<string, string>;
}

const numberOf = (file: string): string | null =>
  lstatSync(file, { bigint: true, throwIfNoEntry: false })?.ino.toString() ?? null;

/** Opening a database makes files beside it, which changes the time of its folder. */
const markOf = (file: string): string => {
  const { ino, mtimeNs } = lstatSync(file, { bigint: true });
  return `${ino}:${mtimeNs}`;
};

/** The entries of the folder that are data: a restore replaces them. */
export const dataEntries = (dataDir: string): string[] => readdirSync(dataDir).filter((name) => !isToolEntry(name));

export const isSwapDecided = (dataDir: string): boolean => existsSync(placesOf(dataDir).decision);

/** Whether a restore runs, or was stopped, that has not changed the present data. */
export const isRestoreUnfinished = (dataDir: string): boolean =>
  isThere(placesOf(dataDir).fresh) && !isSwapDecided(dataDir);

/** The entries that are neither the old nor the new ones, or are nowhere. */
function conflictsIn(dataDir: string, decision: Decision): string[] {
  const { fresh, old } = placesOf(dataDir);
  const isPlaced = (name: string): boolean => {
    const number = numberOf(path.join(dataDir, name));
    return number !== null && Object.hasOwn(decision.new, name) && decision.new[name] === number;
  };
  const isOld = (name: string): boolean =>
    Object.hasOwn(decision.old, name) &&
    !isThere(path.join(old, name)) &&
    decision.old[name] === markOf(path.join(dataDir, name));
  const strange = dataEntries(dataDir).filter((name) => !isPlaced(name) && !isOld(name));
  const lost = Object.keys(decision.new).filter((name) => !isThere(path.join(fresh, name)) && !isPlaced(name));
  return [...new Set([...strange, ...lost])];
}

function conflict(dataDir: string, names: readonly string[]): DataBackupError {
  const { folder, fresh, old } = placesOf(dataDir);
  return new DataBackupError(
    `A restore into ${dataDir} was stopped while it put the new data in place, and something else has used the folder ` +
      `since then (${names.join(', ')}), for example a server of an older version. Nothing was deleted: what is left of ` +
      `the restored data is in ${fresh}, the data from before the restore in ${old}, and the rest of both in ${dataDir}. ` +
      `Restore the archive into a new, empty folder or volume, and keep this one until you need nothing more of it. To ` +
      `use this folder as it is now, move ${folder} out of it.`,
  );
}

function readDecision(file: string): Decision {
  try {
    const { old, new: fresh } = JSON.parse(readFileSync(file, 'utf8')) as Decision;
    return { old: { ...old }, new: { ...fresh } };
  } catch {
    throw new DataBackupError(`${file}, which says how to finish a restore, cannot be read. Nothing was changed.`);
  }
}

/**
 * Finishes a swap that was decided; the data is whole afterwards. What a restore left that was stopped before stays: it
 * is no data, and may belong to a user whose files this process cannot delete. Under the start lock (data-locks.ts).
 */
export function finishSwap(dataDir: string): void {
  if (!isSwapDecided(dataDir)) return;
  const { folder, fresh, old, decision: file } = placesOf(dataDir);
  const decision = readDecision(file);
  const conflicts = conflictsIn(dataDir, decision);
  if (conflicts.length > 0) throw conflict(dataDir, conflicts);
  for (const name of dataEntries(dataDir)) {
    const isNew = decision.new[name] === numberOf(path.join(dataDir, name));
    if (!isNew) renameSync(path.join(dataDir, name), path.join(old, name));
  }
  for (const name of readdirSync(fresh)) renameSync(path.join(fresh, name), path.join(dataDir, name));
  rmSync(file);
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

const each = (names: readonly string[], value: (name: string) => string): Record<string, string> =>
  Object.fromEntries(names.map((name) => [name, value(name)]));

/** Decides that the new data, whole and checked, takes the place of the present data; finishSwap does it. */
export function decideSwap(dataDir: string): void {
  const { folder, fresh, decision } = placesOf(dataDir);
  const entries: Decision = {
    old: each(dataEntries(dataDir), (name) => markOf(path.join(dataDir, name))),
    new: each(readdirSync(fresh), (name) => numberOf(path.join(fresh, name))!),
  };
  publishFile(decision, `${JSON.stringify(entries)}\n`, { prepare: (temp) => giveToOwnerOf(folder, temp) });
}
