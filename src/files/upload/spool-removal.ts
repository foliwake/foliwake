// Removing a session's spool folder in this process (spool.ts): when its session ended, and by the sweep for sessions
// that ended elsewhere. Pinned parts are doomed, not unlinked, and reservations go with their attempts (the budget
// invariant at the top of spool.ts); the folder goes once nothing in it is charged.
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import type { FileSite } from './context.js';
import { endReservation } from './disk-reservations.js';
import * as ledger from './spool-ledger.js';
import { UPLOAD_ID, isPartName, sessionDir, settleNow, unlinkCharged } from './spool-files.js';

// In the folder's turn: stops the attempts, unlinks the parts nothing pins and dooms the pinned ones; reservations
// go with their attempts. The folder goes once nothing in it is charged.
async function removeNow(dir: string): Promise<void> {
  ledger.stopAttempts(dir);
  ledger.markRemoved(dir);
  for (const name of ledger.chargedNames(dir).filter(isPartName)) {
    const file = path.join(dir, name);
    if (ledger.isPinned(file)) ledger.doom(file);
    else await unlinkCharged(dir, name);
  }
  await settleNow(dir);
}

/** Removes a session's spooled parts (as the budget invariant allows) and stops its attempts; never throws. */
export async function removeSpool(site: FileSite, id: string): Promise<void> {
  const dir = sessionDir(site, id);
  await ledger.folderTurns.following(dir, () => removeNow(dir)).catch(() => {});
  endReservation(dir);
}

/** How long a session's folder rests before a sweep asks whether its session still needs it. */
const IDLE_FOLDER_MS = 60 * 60 * 1000;
/** At most this many folders are asked about in one sweep. */
const SWEEP_FOLDERS = 50;

/**
 * Removes the folders of sessions that ended, expired or are gone while this process held parts of them: a session
 * completed or taken over on another server process never comes back here to remove its folder. Only folders idle
 * for an hour are asked about, a few at a time, from `start` in the sorted list of folders on (so every folder comes
 * up in turn); `stillNeeded` reads the session record. Answers where the next sweep starts. Never throws.
 */
export async function sweepScratch(
  site: FileSite,
  stillNeeded: (id: string) => Promise<boolean>,
  now: number,
  start = 0,
): Promise<number> {
  const names = await readdir(site.scratchDir).catch(() => [] as string[]);
  const all = names.filter((name) => UPLOAD_ID.test(name)).sort();
  const from = start < all.length ? start : 0;
  const sessions = all.slice(from, from + SWEEP_FOLDERS);
  await sweepFolders(site, sessions, stillNeeded, now);
  return from + sessions.length;
}

async function sweepFolders(
  site: FileSite,
  sessions: string[],
  stillNeeded: (id: string) => Promise<boolean>,
  now: number,
) {
  for (const id of sessions) {
    const modified = (await stat(sessionDir(site, id)).catch(() => null))?.mtimeMs ?? now;
    if (now - modified < IDLE_FOLDER_MS) continue;
    if (!(await stillNeeded(id).catch(() => true))) await removeSpool(site, id);
  }
}
