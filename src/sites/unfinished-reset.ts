// A storage reset that stopped before the storage was emptied (operations/storage-reset.ts): the site has no state
// binding then, and deletes of the stopped reset may still land in its storage. Only the reset itself, resumed, waits
// for them and binds the site again; whatever else would bind it (a first code release, an adoption) is refused here.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { optionalPropertyOf } from '../publish/records.js';
import { SiteBindingError, parse } from './binding-records.js';

/** The progress record of a storage reset. */
export const resetMarkerPath = (stateDir: string): string => path.join(stateDir, 'reset-storage.json');

/** The step after which nothing of the reset deletes any more. */
const STORAGE_EMPTIED = 'clear-storage';

/** Refuses to bind a site whose reset stopped before its storage was emptied; a record nobody can read counts as one. */
export async function refuseUnfinishedReset({ id, stateDir }: { id: string; stateDir: string }): Promise<void> {
  let text: Buffer;
  try {
    text = await readFile(resetMarkerPath(stateDir));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const done = optionalPropertyOf(parse(text), 'done');
  if (Array.isArray(done) && done.includes(STORAGE_EMPTIED)) return;
  const message = `A storage reset of site "${id}" stopped before it ended; run it again. Nothing was changed.`;
  throw new SiteBindingError('SITE_RESET_UNFINISHED', message);
}
