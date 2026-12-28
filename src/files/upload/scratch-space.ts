// Free disk for spooled uploads (spool.ts). A file that travels over the server's scratch disk is spooled whole before
// it is stored, and on a local folder it is stored on the same disk too. So its whole need is promised before its first
// part is taken, and an upload that could fill the disk is refused before a byte of it: two large uploads at once may
// not both count on the same free space.
//
// A promise is kept in this process's memory. What its session already spooled is counted by the ledger
// (spool-ledger.ts) and is on the disk, so only the rest of a promise is held against the free space. The promise of a
// session that is idle lapses, and is asked for again with its next part. Another process on the same disk is not known
// here; the reserve that always stays free is for it and for everything else on the disk.
import { statfs } from 'node:fs/promises';
import path from 'node:path';

import { hasMultipart } from '@foliwake/versioned-repository/store';

import { isCheckedWhole } from '../byte-reader.js';
import { sizeText } from '../size-limits.js';
import { type FileSite, type UploadContext, modeOf } from './context.js';
import type { DeclaredFile, Refusal } from './declared.js';
import { UploadProblem } from './problems.js';
import { CLAIM_IDLE_MS, type UploadSessionRecord } from './sessions.js';
import { spoolBudgetOf } from './spool.js';
import { sessionDir } from './spool-files.js';
import * as ledger from './spool-ledger.js';

/** What stays free on the disk, whatever is uploaded. */
export const KEPT_FREE_BYTES = 256 * 1024 * 1024;

/** The free bytes of the disk `dir` is on or will be on. */
async function freeAt(dir: string): Promise<number> {
  try {
    const { bavail, bsize } = await statfs(dir);
    return bavail * bsize;
  } catch (error) {
    const parent = path.dirname(dir);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === dir) throw error;
    return freeAt(parent);
  }
}

const freeOf = (site: FileSite): Promise<number> => site.freeBytes?.() ?? freeAt(site.scratchDir);

type Sized = Pick<UploadSessionRecord, 'bytes' | 'partBytes'>;

/** What an upload takes of the disk at most: its spool, and beside a local folder store the stored file. */
function needOf({ store }: FileSite, sized: Sized, file: DeclaredFile): number {
  const copy = hasMultipart(store) ? 0 : sized.bytes;
  return spoolBudgetOf(sized, isCheckedWhole(file.format)) + copy;
}

const FULL: Refusal = {
  code: 'FILE_SCRATCH_FULL',
  message: "The server's disk has no room for this upload beside the others now; try again later, or free some space.",
};

/** Why a file cannot begin its upload now for want of disk; null when it can, or when it does not use the disk. */
export async function scratchRefusal(context: UploadContext, file: DeclaredFile): Promise<Refusal | null> {
  const { site, settings } = context;
  if ((await modeOf(site.store, file, context.run)) !== 'spool') return null;
  const need = needOf(site, { bytes: file.bytes, partBytes: settings.partBytes }, file);
  const free = (await freeOf(site)) - ledger.promisedBytes(settings.now() - CLAIM_IDLE_MS, null) - KEPT_FREE_BYTES;
  if (need <= free) return null;
  return { ...FULL, message: `${FULL.message} It needs ${sizeText(need)}.` };
}

/** Promises the disk that the rest of a session needs, before a part of it is taken; refuses when it is not there. */
export async function promiseScratch(
  { site, settings }: UploadContext,
  session: UploadSessionRecord,
  file: DeclaredFile,
): Promise<void> {
  const dir = sessionDir(site, session.id);
  const now = settings.now();
  const lapsed = now - CLAIM_IDLE_MS;
  const held = ledger.promisedTo(dir);
  if (held !== undefined && held.at > lapsed) return ledger.promise(dir, held.bytes, now);
  const free = await freeOf(site);
  // From here to the promise nothing waits, so of two uploads that ask at once the second sees the first.
  const bytes = needOf(site, session, file);
  const rest = Math.max(0, bytes - ledger.chargedIn(dir));
  if (rest > free - ledger.promisedBytes(lapsed, dir) - KEPT_FREE_BYTES)
    throw new UploadProblem(507, FULL.code, FULL.message);
  ledger.promise(dir, bytes, now);
}
