// What this server process knows of its own spool folders (spool.ts), in memory, by session folder: whose turn it is
// to change the folder, the ledger of the bytes the folder charges to its session's budget, the part files in use
// (pinned), the ones to remove once let go (doomed), the folders removed, and the attempts in progress. The scratch
// folder is private to the process (scratch-folder.ts), so nothing else changes what this ledger describes.
import path from 'node:path';

/** Steps on one session folder that must not interleave, by folder: each waits for the one before it. */
const turns = new Map<string, Promise<void>>();

/** Runs `step` once every step queued on the folder before it has ended. */
export async function inTurn<T>(dir: string, step: () => Promise<T>): Promise<T> {
  const before = turns.get(dir) ?? Promise.resolve();
  const mine = before.then(step);
  const done = mine.then(
    () => {},
    () => {},
  );
  turns.set(dir, done);
  try {
    return await mine;
  } finally {
    if (turns.get(dir) === done) turns.delete(dir);
  }
}

/** A file the folder charges: its bytes in full, a reservation's or a part's, and how many the disk has taken. */
interface Charge {
  bytes: number;
  onDisk: number;
}

/** By folder: every file name the folder charges. */
const ledgers = new Map<string, Map<string, Charge>>();

const ledgerOf = (dir: string): Map<string, Charge> => ledgers.get(dir) ?? new Map<string, Charge>();
const chargesOf = (dir: string): Charge[] => [...ledgerOf(dir).values()];

let written = 0;

/** Every byte this process wrote for uploads since it began: how much came in between is the difference of two. */
export const writtenSoFar = (): number => written;

/** The disk took so many more bytes. */
export const countWritten = (bytes: number): void => void (written += bytes);

/**
 * Charges a file to the folder; only in the folder's turn (a charge is added only after its count). `onDisk`: what of
 * it the disk has already; nothing of a reservation.
 */
export function charge(dir: string, name: string, bytes: number, onDisk = 0): void {
  ledgers.set(dir, ledgerOf(dir).set(name, { bytes, onDisk }));
}

/** The disk took so many more bytes of a charged file. */
export function wrote(dir: string, name: string, bytes: number): void {
  countWritten(bytes);
  const charged = ledgerOf(dir).get(name);
  if (charged !== undefined) charged.onDisk += bytes;
}

/** Takes a file that is about to be unlinked off the disk; answers how to put it back if it stays. */
export function leaveDisk(dir: string, name: string): () => void {
  const charged = ledgerOf(dir).get(name);
  if (charged === undefined) return () => {};
  const { onDisk } = charged;
  charged.onDisk = 0;
  return () => void (charged.onDisk = onDisk);
}

/** Lets a file's charge go: only once the file is gone and nothing holds it open. */
export function discharge(dir: string, name: string): void {
  const ledger = ledgerOf(dir);
  ledger.delete(name);
  if (ledger.size === 0) ledgers.delete(dir);
}

export const chargeOf = (dir: string, name: string): number | undefined => ledgerOf(dir).get(name)?.bytes;

export const chargedNames = (dir: string): string[] => [...ledgerOf(dir).keys()];

/** The bytes the folder charges now, written or not: what its session's budget is held to. */
export const chargedIn = (dir: string): number => chargesOf(dir).reduce((sum, { bytes }) => sum + bytes, 0);

/** The bytes of the folder that are on the disk now, and so missing from its free space (disk-reservations.ts). */
export const onDiskIn = (dir: string): number => chargesOf(dir).reduce((sum, { onDisk }) => sum + onDisk, 0);

/** Part files in use, by path, with how many users. */
const pins = new Map<string, number>();
/** Part files to remove once nothing pins them (their session ended while a reader held them). */
const doomed = new Set<string>();

/** Pins the files (only in their folder's turn); answers how to let them go, once. `whenFree`: a doomed file freed. */
export function pin(files: string[], whenFree: (file: string) => void): () => void {
  for (const file of files) pins.set(file, (pins.get(file) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const file of files) unpin(file, whenFree);
  };
}

function unpin(file: string, whenFree: (file: string) => void): void {
  const left = (pins.get(file) ?? 1) - 1;
  if (left > 0) return void pins.set(file, left);
  pins.delete(file);
  if (doomed.has(file)) whenFree(file);
}

export const isPinned = (file: string): boolean => pins.has(file);

/** The files of a folder pinned now. */
export const pinnedIn = (dir: string): Set<string> =>
  new Set([...pins.keys()].filter((file) => path.dirname(file) === dir));

export const doom = (file: string): void => void doomed.add(file);
export const isDoomed = (file: string): boolean => doomed.has(file);
export const spare = (file: string): void => void doomed.delete(file);

/** Folders whose session ended: removed from disk once nothing in them is charged. */
const removed = new Set<string>();

export const markRemoved = (dir: string): void => void removed.add(dir);
export const isRemoved = (dir: string): boolean => removed.has(dir);
export const unmarkRemoved = (dir: string): void => void removed.delete(dir);

/** Attempts in progress, by session folder: removing the folder stops them. */
const attempts = new Map<string, Set<AbortController>>();

/** An attempt registered on a folder: its signal (the folder was removed), and how to end the registration. */
export interface Tracked {
  signal: AbortSignal;
  untrack(): void;
}

/** Registers an attempt on the folder. */
export function track(dir: string): Tracked {
  const attempt = new AbortController();
  const all = attempts.get(dir) ?? new Set<AbortController>();
  attempts.set(dir, all.add(attempt));
  const untrack = () => {
    all.delete(attempt);
    if (all.size === 0 && attempts.get(dir) === all) attempts.delete(dir);
  };
  return { signal: attempt.signal, untrack };
}

export function stopAttempts(dir: string): void {
  for (const attempt of attempts.get(dir) ?? []) attempt.abort();
}
