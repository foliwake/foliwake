// The files of this process's spool folders (spool.ts), as every spool step names, finds and unlinks them, by the
// budget invariant written at the top of spool.ts: a charge goes only once its file is unlinked and nothing holds it
// open, and a pinned part is never unlinked (a doomed one goes when the last pin is let go).
import { rm, stat } from 'node:fs/promises';
import path from 'node:path';

import type { FileSite } from './context.js';
import type { ReceivedPart } from './sessions.js';
import * as ledger from './spool-ledger.js';

/** A part as the folder knows it: its place, its SHA-256 and its size. */
type KnownPart = Pick<ReceivedPart, 'n' | 'sha256' | 'bytes'>;

export const UPLOAD_ID = /^up_[0-9a-f]{32}$/;

// A session's folder; only for an id this engine makes (sessions.ts checks every record it reads).
export function sessionDir(site: FileSite, id: string): string {
  if (!UPLOAD_ID.test(id)) throw new Error(`not an upload session id: ${JSON.stringify(id)}`);
  return path.join(site.scratchDir, id);
}

export const partName = (part: Pick<ReceivedPart, 'n' | 'sha256'>): string => `${part.n}.${part.sha256}.part`;

export const partPath = (site: FileSite, id: string, part: Pick<ReceivedPart, 'n' | 'sha256'>): string =>
  path.join(sessionDir(site, id), partName(part));

export const isPartName = (name: string): boolean => name.endsWith('.part');

// A file's size, or null when it does not exist. Any other failure is an error.
async function sizeOf(file: string): Promise<number | null> {
  try {
    return (await stat(file)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

// Whether the folder holds the part: charged, not doomed, and on disk with its size.
export async function isHeld(dir: string, part: KnownPart): Promise<boolean> {
  const name = partName(part);
  const file = path.join(dir, name);
  if (ledger.chargeOf(dir, name) !== part.bytes || ledger.isDoomed(file)) return false;
  return (await sizeOf(file)) === part.bytes;
}

// Unlinks a charged file, then lets its charge go (a failed unlink keeps it charged).
export async function unlinkCharged(dir: string, name: string): Promise<void> {
  const putBack = ledger.leaveDisk(dir, name); // before the unlink: the disk may show the space first
  try {
    await rm(path.join(dir, name), { force: true });
  } catch (error) {
    putBack();
    throw error;
  }
  ledger.discharge(dir, name);
}

// In the folder's turn: a removed folder with nothing charged any more goes from disk (whatever else is in it).
export async function settleNow(dir: string): Promise<void> {
  if (!ledger.isRemoved(dir) || ledger.chargedIn(dir) > 0) return;
  await rm(dir, { recursive: true, force: true });
  ledger.unmarkRemoved(dir);
}

export const settle = (dir: string): Promise<void> =>
  ledger.folderTurns.following(dir, () => settleNow(dir)).catch(() => {});

// A doomed part nothing pins any more: unlinked in its folder's turn, then its folder settled.
export function unlinkWhenFree(file: string): void {
  const dir = path.dirname(file);
  const unlink = async () => {
    if (ledger.isPinned(file)) return; // pinned again meanwhile (an attempt begun): its release frees it
    ledger.spare(file);
    await unlinkCharged(dir, path.basename(file));
    await settleNow(dir);
  };
  void ledger.folderTurns.following(dir, unlink).catch(() => {});
}
