// This server process's scratch folder for a site's spooled uploads (spool.ts): `<root>/process-<random>`, made up
// when the process starts and private to it. No other process reads, counts or removes anything in it that may still
// be used. The random name is no identity and no lock: nothing ever asks whether the process that made it lives.
//
// What a process that ended (or was restarted) leaves behind goes by session, never as a whole folder: a session
// folder in another process's folder is removed once nothing in it is newer than the session lifetime (7 days) and
// a day more. Its session expired by then, and a request that found it open a moment before expiry ended long ago,
// so no process uses it again. It is renamed away before it is removed. A process folder itself is only removed when
// it is empty (rmdir), which fails harmlessly if its process just made something in it; a live process makes it again
// when it needs it.
import { randomBytes } from 'node:crypto';
import { readdir, rename, rm, rmdir, stat } from 'node:fs/promises';
import path from 'node:path';

import { SESSION_LIFETIME_MS } from './sessions.js';

const PROCESS_FOLDER = /^process-[0-9a-f]{16}$/;
const REMOVING_FOLDER = /^removing-[0-9a-f]{16}$/;
const SESSION_FOLDER = /^up_[0-9a-f]{32}$/;

/** A session folder this long untouched belongs to a session that expired, and to no request still running. */
const EXPIRED_FOLDER_MS = SESSION_LIFETIME_MS + 24 * 60 * 60 * 1000;

/** This process's folder name, made up once when the module loads. */
const THIS_PROCESS = `process-${randomBytes(8).toString('hex')}`;

/** This server process's own scratch folder under `root`, where every process of the server has its own. */
export const processScratchDir = (root: string): string => path.join(root, THIS_PROCESS);

// The newest time of anything in a folder, the folder included.
async function newestIn(dir: string): Promise<number> {
  let newest = (await stat(dir)).mtimeMs;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const inner = path.join(dir, entry.name);
    const time = entry.isDirectory() ? await newestIn(inner) : (await stat(inner)).mtimeMs;
    newest = Math.max(newest, time);
  }
  return newest;
}

// A folder that cannot be read whole is not known to be expired.
const isExpiredFolder = async (dir: string, now: number): Promise<boolean> =>
  now - (await newestIn(dir).catch(() => now)) > EXPIRED_FOLDER_MS;

// Renames the folder away into the root (another process may be removing it too: then this one does nothing), then
// removes it; what a removal that stopped half way leaves is removed by a later one.
async function removeFolder(root: string, dir: string): Promise<void> {
  const away = path.join(root, `removing-${randomBytes(8).toString('hex')}`);
  const moved = await rename(dir, away).then(
    () => true,
    () => false,
  );
  if (moved) await rm(away, { recursive: true, force: true }).catch(() => {});
}

/** Test seam: called after a session folder is found expired, before it is removed. */
export interface RemovalSeam {
  beforeRemoving?(dir: string): Promise<void>;
}

// Removes the expired session folders in another process's folder, one by one, each by its own age.
async function removeExpiredSessions(root: string, processDir: string, now: number, seam: RemovalSeam) {
  const names = await readdir(processDir).catch(() => [] as string[]);
  for (const name of names) {
    const dir = path.join(processDir, name);
    if (!SESSION_FOLDER.test(name) || !(await isExpiredFolder(dir, now))) continue;
    await seam.beforeRemoving?.(dir);
    await removeFolder(root, dir);
  }
}

/**
 * Removes, next to `ownDir`, the expired session folders of other processes, their folders once empty, and what is
 * left of an earlier removal. Only in the layout processScratchDir makes: a folder of another name is never looked
 * at. Never throws.
 */
export async function removeAbandonedFolders(ownDir: string, now: number, seam: RemovalSeam = {}): Promise<void> {
  if (!PROCESS_FOLDER.test(path.basename(ownDir))) return;
  const root = path.dirname(ownDir);
  const names = await readdir(root).catch(() => [] as string[]);
  for (const name of names) {
    const dir = path.join(root, name);
    if (REMOVING_FOLDER.test(name)) await rm(dir, { recursive: true, force: true }).catch(() => {});
    if (!PROCESS_FOLDER.test(name) || name === path.basename(ownDir)) continue;
    await removeExpiredSessions(root, dir, now, seam);
    await rmdir(dir).catch(() => {}); // only an empty folder: fails while anything is in it
  }
}
