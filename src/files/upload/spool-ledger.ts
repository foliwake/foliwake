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

/** By folder: every file name the folder charges, with its bytes (a reservation's, or a part's). */
const ledgers = new Map<string, Map<string, number>>();

const ledgerOf = (dir: string): Map<string, number> => ledgers.get(dir) ?? new Map<string, number>();

/** Charges a file to the folder; only in the folder's turn (a charge is added only after its count). */
export function charge(dir: string, name: string, bytes: number): void {
  ledgers.set(dir, ledgerOf(dir).set(name, bytes));
}

/** Lets a file's charge go: only once the file is gone and nothing holds it open. */
export function discharge(dir: string, name: string): void {
  const ledger = ledgerOf(dir);
  ledger.delete(name);
  if (ledger.size === 0) ledgers.delete(dir);
}

export const chargeOf = (dir: string, name: string): number | undefined => ledgerOf(dir).get(name);

export const chargedNames = (dir: string): string[] => [...ledgerOf(dir).keys()];

/** The bytes the folder charges now. */
export const chargedIn = (dir: string): number => [...ledgerOf(dir).values()].reduce((sum, bytes) => sum + bytes, 0);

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

/** What a session was promised of the disk (scratch-space.ts), and when it last sent a part. */
interface Promised {
  bytes: number;
  at: number;
}

const promises = new Map<string, Promised>();

export const promisedTo = (dir: string): Promised | undefined => promises.get(dir);
export const promise = (dir: string, bytes: number, at: number): void => void promises.set(dir, { bytes, at });
export const forgetPromise = (dir: string): void => void promises.delete(dir);

/** The bytes promised since `since` and not charged yet, those of `except` left out; older promises lapse. */
export function promisedBytes(since: number, except: string | null): number {
  let sum = 0;
  for (const [dir, { bytes, at }] of promises) {
    if (at <= since) promises.delete(dir);
    else if (dir !== except) sum += Math.max(0, bytes - chargedIn(dir));
  }
  return sum;
}
