// A site's entry as written, and its replacement at a revision, wherever this runtime keeps it: the
// site database (CoreRuntime.siteEntries, revisions are numbers) or a project file
// (CoreRuntime.siteEntryFile, revisions are `sha256:` of the file). One string revision for both.
import { SiteWriteError } from '../../sites/site-writes.js';
import { storageTarget } from '../../sites/storage-config.js';
import type { JsonObject } from '../../sites/store/types.js';
import { refusal } from '../errors.js';
import type { CoreRuntime } from '../runtime.js';

export interface SiteEntryAt {
  entry: JsonObject;
  revision: string;
  /** The entry is in the site database (else in the project file); organisation rules apply in both. */
  stored: boolean;
}

const conflict = () =>
  refusal('CONFIG_CONFLICT', 'conflict', 'The site settings changed since they were read; read them again and retry.');

const readOnly = () => refusal('SITES_READ_ONLY', 'refused', 'This server cannot change the settings of its sites.');

const notFound = () => refusal('SITE_UNKNOWN', 'not_found', 'There is no such site.');

async function inDatabase(runtime: CoreRuntime): Promise<boolean> {
  return runtime.siteEntries !== undefined && (await runtime.siteEntries.available());
}

export async function readSiteEntry(runtime: CoreRuntime, siteId: string): Promise<SiteEntryAt> {
  if (await inDatabase(runtime)) {
    const stored = await runtime.siteEntries!.get(siteId);
    if (!stored) throw notFound();
    return { entry: stored.entry, revision: String(stored.revision), stored: true };
  }
  if (!runtime.siteEntryFile) throw readOnly();
  const found = await runtime.siteEntryFile.read(siteId);
  if (!found) throw notFound();
  return { ...found, stored: false };
}

/** The storage a site's entry names now, as its settings name it (`storageTarget`); null when it names none. */
export async function entryTargetOf(runtime: CoreRuntime, siteId: string): Promise<string | null> {
  const { storage } = (await readSiteEntry(runtime, siteId)).entry;
  const { endpoint, bucket } = (storage ?? {}) as { endpoint?: unknown; bucket?: unknown };
  return typeof endpoint === 'string' && typeof bucket === 'string' ? storageTarget({ endpoint, bucket }) : null;
}

async function writeToDatabase(
  runtime: CoreRuntime,
  siteId: string,
  entry: JsonObject,
  revision: string,
  actor: string,
) {
  const expectRevision = Number(revision);
  if (!Number.isSafeInteger(expectRevision)) throw conflict();
  try {
    return String((await runtime.siteEntries!.update(siteId, entry, { expectRevision, actor })).revision);
  } catch (error) {
    if (error instanceof SiteWriteError && error.code === 'SITE_CONFLICT') throw conflict();
    throw error;
  }
}

/** Replaces the entry at `revision`; CONFIG_CONFLICT when it moved. Answers the new revision. */
export async function writeSiteEntry(
  runtime: CoreRuntime,
  at: SiteEntryAt,
  siteId: string,
  entry: JsonObject,
  actor: string,
) {
  if (at.stored) return writeToDatabase(runtime, siteId, entry, at.revision, actor);
  try {
    return (await runtime.siteEntryFile!.write(siteId, entry, { expectRevision: at.revision, actor })).revision;
  } catch (error) {
    if (error instanceof Error && error.name === 'SiteEntryConflict') throw conflict();
    throw error;
  }
}
