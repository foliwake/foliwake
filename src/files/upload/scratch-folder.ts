// This server process's scratch folder for a site's spooled uploads (spool.ts): `<root>/process-<random>`, made up
// when the process starts and private to it. No other process reads, counts or removes anything in it while it may
// be used. The random name is no identity and no lock: nothing ever asks whether the process that made it lives.
//
// A folder of a process that ended (or was restarted) is left behind, and is removed once nothing in it is newer than
// the session lifetime (7 days): every session that put anything there has expired by then, so nothing in it can be
// used again by any process. It is renamed away before it is removed, so a process that comes back to its folder
// after a week's pause makes a new one; its attempts in progress then fail and are sent again.
import { randomBytes } from 'node:crypto';
import { readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import { SESSION_LIFETIME_MS } from './sessions.js';

const PROCESS_FOLDER = /^process-[0-9a-f]{16}$/;
const REMOVING_FOLDER = /^removing-[0-9a-f]{16}$/;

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

// A folder that cannot be read whole is not known to be abandoned.
const isAbandoned = async (dir: string, now: number): Promise<boolean> =>
  now - (await newestIn(dir).catch(() => now)) > SESSION_LIFETIME_MS;

// Renames the folder away (another process may be removing it too: then this one does nothing), then removes it.
async function removeFolder(dir: string): Promise<void> {
  const away = path.join(path.dirname(dir), `removing-${randomBytes(8).toString('hex')}`);
  const moved = await rename(dir, away).then(
    () => true,
    () => false,
  );
  if (moved) await rm(away, { recursive: true, force: true }).catch(() => {});
}

/**
 * Removes the scratch folders of other processes next to `ownDir` that are abandoned (see above), and what is left
 * of an earlier removal. Only in the layout processScratchDir makes: a folder of another name is never looked at.
 * Never throws.
 */
export async function removeAbandonedFolders(ownDir: string, now: number): Promise<void> {
  if (!PROCESS_FOLDER.test(path.basename(ownDir))) return;
  const root = path.dirname(ownDir);
  const names = await readdir(root).catch(() => [] as string[]);
  for (const name of names) {
    const dir = path.join(root, name);
    if (REMOVING_FOLDER.test(name)) await rm(dir, { recursive: true, force: true }).catch(() => {});
    if (!PROCESS_FOLDER.test(name) || name === path.basename(ownDir)) continue;
    if (await isAbandoned(dir, now)) await removeFolder(dir);
  }
}
