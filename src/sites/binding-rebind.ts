// The sanctioned rewrites of a state binding (`<stateDir>/site-binding.json`, ./binding-records.ts): a
// storage move points the site's state at its new storage, and a cancel of that move, before its commit,
// points it back. The old record is archived first, then the new one replaces it whole (a temporary file and
// a rename), so a crash leaves the old binding or the new one, never a mix. Every write of the engine checks
// the state binding against its settings: once rewritten, a process that still holds the old storage
// settings can no longer write anywhere (the fence); once restored, the site writes to its storage again.
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { canonicalBytes } from '../shared/canonical.js';
import {
  STATE_BINDING_FILE,
  SiteBindingError,
  readStateBinding,
  stateBindingPath,
  stateBindingRecord,
} from './binding-records.js';

export interface RebindSite {
  id: string;
  stateDir: string;
}

/** Where the record a rebind replaced is kept: `<stateDir>/archive/<name>/site-binding.json`. */
export const reboundArchive = (stateDir: string, name: string): string =>
  path.join(stateDir, 'archive', name, STATE_BINDING_FILE);

async function archiveOnce(file: string, archived: string): Promise<void> {
  if (existsSync(archived)) return;
  await mkdir(path.dirname(archived), { recursive: true, mode: 0o700 });
  const partial = `${archived}.${randomBytes(4).toString('hex')}.tmp`;
  await copyFile(file, partial);
  await rename(partial, archived);
}

async function replaceWhole(file: string, bytes: Uint8Array): Promise<void> {
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(temp, bytes, { flag: 'wx' });
  await rename(temp, file);
}

/**
 * Binds the site's state to `storageTarget`; the old record goes to the archive `archiveName` first.
 * Done again (a resume), it changes nothing. Refused (SITE_STATE_CONFLICT) when the state is not bound
 * to this site.
 */
export async function rebindState(
  site: RebindSite,
  storageTarget: string,
  archiveName: string,
  now: () => Date = () => new Date(),
): Promise<'rebound' | 'already'> {
  const current = await readStateBinding(site.stateDir);
  if (current?.site !== site.id) {
    const message = `State directory ${site.stateDir} is not bound to site "${site.id}"; nothing was changed.`;
    throw new SiteBindingError('SITE_STATE_CONFLICT', message);
  }
  if (current.storage_target === storageTarget) return 'already';
  const file = stateBindingPath(site.stateDir);
  await archiveOnce(file, reboundArchive(site.stateDir, archiveName));
  const record = stateBindingRecord({
    site: site.id,
    storageTarget,
    createdAt: now().toISOString(),
    adopted: current.adopted,
  });
  await replaceWhole(file, canonicalBytes(record));
  return 'rebound';
}

function stateConflict(site: RebindSite, what: string): SiteBindingError {
  const message = `State directory ${site.stateDir} ${what}; nothing was changed.`;
  return new SiteBindingError('SITE_STATE_CONFLICT', message);
}

/** The bytes the rebind `archiveName` archived, when they bind this site to `storageTarget`; else null. */
async function archivedRecord(site: RebindSite, archiveName: string, storageTarget: string) {
  const archived = reboundArchive(site.stateDir, archiveName);
  if (!existsSync(archived)) return null;
  const record = await readStateBinding(path.dirname(archived));
  if (record?.site !== site.id || record.storage_target !== storageTarget) return null;
  return readFile(archived);
}

/**
 * Undoes the rebind `archiveName` from `back.from` to `back.to` (a cancelled move): the archived record is
 * put back whole (a new one when the archive is gone). Done again, it changes nothing. Refused
 * (SITE_STATE_CONFLICT) when the state is bound to another site or to storage other than these two.
 */
export async function restoreState(
  site: RebindSite,
  back: { from: string; to: string },
  archiveName: string,
  now: () => Date = () => new Date(),
): Promise<'restored' | 'already'> {
  const current = await readStateBinding(site.stateDir);
  if (current?.site !== site.id) throw stateConflict(site, `is not bound to site "${site.id}"`);
  if (current.storage_target === back.from) return 'already';
  if (current.storage_target !== back.to) throw stateConflict(site, 'is bound to storage the move did not name');
  const archived = await archivedRecord(site, archiveName, back.from);
  const fields = { site: site.id, storageTarget: back.from, createdAt: now().toISOString(), adopted: current.adopted };
  await replaceWhole(stateBindingPath(site.stateDir), archived ?? canonicalBytes(stateBindingRecord(fields)));
  return 'restored';
}
