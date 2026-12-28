// Free disk for spooled uploads (spool.ts). A file that travels over the server's scratch disk is spooled whole before
// it is stored, and on a local folder it is stored on the same disk too. So its whole need is reserved before its first
// part is taken, and an upload that could fill the disk is refused before a byte of it: two large uploads at once may
// not both count on the same free space.
//
// Every request that writes for a session holds its reservation while it works (holdingScratch), a completion as well
// as a part, so it never lapses under them; that of an idle session does, and is asked for again by its next request.
// The sum is made in disk-reservations.ts. It is kept in this process's memory: another process on the same disk is not
// known here, and the reserve that always stays free is for it and for everything else on the disk.
import { statfs } from 'node:fs/promises';
import path from 'node:path';

import { hasMultipart } from '@foliwake/versioned-repository/store';

import { isCheckedWhole } from '../byte-reader.js';
import { sizeText } from '../size-limits.js';
import { type FileSite, type UploadContext, modeOf } from './context.js';
import type { DeclaredFile, Refusal } from './declared.js';
import { type DiskHold, type DiskNeed, hasRoom, joinReservation, measure, reserveDisk } from './disk-reservations.js';
import { UploadProblem } from './problems.js';
import { CLAIM_IDLE_MS, type UploadSessionRecord } from './sessions.js';
import { spoolBudgetOf } from './spool.js';
import { sessionDir } from './spool-files.js';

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
function needOf({ store }: FileSite, sized: Sized, file: DeclaredFile): DiskNeed {
  const spool = spoolBudgetOf(sized, isCheckedWhole(file.format));
  return { spool, copy: hasMultipart(store) ? 0 : sized.bytes };
}

const FULL: Refusal = {
  code: 'FILE_SCRATCH_FULL',
  message: "The server's disk has no room for this upload beside the others now; try again later, or free some space.",
};

/** Reservations last used before this time are over. */
const lapseTime = ({ now }: UploadContext['settings']): number => now() - CLAIM_IDLE_MS;

/** Why a file cannot begin its upload now for want of disk; null when it can, or when it does not use the disk. */
export async function scratchRefusal(context: UploadContext, file: DeclaredFile): Promise<Refusal | null> {
  const { site, settings } = context;
  if ((await modeOf(site.store, file, context.run)) !== 'spool') return null;
  const need = needOf(site, { bytes: file.bytes, partBytes: settings.partBytes }, file);
  const since = lapseTime(settings);
  const measured = await measure(null, since, () => freeOf(site));
  if (hasRoom(measured, { dir: null, need, since, keptFree: KEPT_FREE_BYTES })) return null;
  return { ...FULL, message: `${FULL.message} It needs ${sizeText(need.spool + need.copy)}.` };
}

/** The reservation of a session, live and held: the one it has, or one made now; refused when the room is not there. */
async function reserved({ site, settings }: UploadContext, session: UploadSessionRecord, file: DeclaredFile) {
  const dir = sessionDir(site, session.id);
  const since = lapseTime(settings);
  const live = joinReservation(dir, since);
  if (live !== null) return live;
  const measured = await measure(dir, since, () => freeOf(site));
  // From here to the reservation nothing waits, so of two uploads that ask at once the second sees the first.
  const meanwhile = joinReservation(dir, since);
  if (meanwhile !== null) return meanwhile;
  const need = needOf(site, session, file);
  if (!hasRoom(measured, { dir, need, since, keptFree: KEPT_FREE_BYTES })) {
    throw new UploadProblem(507, FULL.code, FULL.message);
  }
  return reserveDisk(dir, need);
}

/**
 * Runs `work`, which writes for a session, while the disk that the whole session needs is reserved for it: the parts
 * still to come, and the stored file. Refuses before anything is written when that is not there.
 */
export async function holdingScratch<T>(
  context: UploadContext,
  { session, file }: { session: UploadSessionRecord; file: DeclaredFile },
  work: (hold: DiskHold) => Promise<T>,
): Promise<T> {
  const hold = await reserved(context, session, file);
  try {
    return await work(hold);
  } finally {
    hold.release(context.settings.now());
  }
}
