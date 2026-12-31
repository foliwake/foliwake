// The setting `operationDetails` of a site as its configuration has it at this moment, and held still while something
// is done by it: a changed setting then takes effect before the work or after it, never in the middle. The sites of a
// server are changed under the write lock of its database, a configuration file under a lock beside it; both are taken
// here without waiting. (Somebody who edits the file in an editor takes no lock: then the last look before the work
// decides.) The site must also have the state folder and the storage that it had when it was shown. Nothing of the
// configuration is written.
import { accessSync, constants, existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { configLockOf } from '../../admin/config-file.js';
import { withFileLock } from '../../shared/file-lock.js';
import { rollBack } from '../../shared/sqlite-transaction.js';
import { withLocalProjectDefaults } from '../../sites/local-project.js';
import { readServerFile } from '../../sites/server-file.js';
import { serverDatabaseFile } from '../../sites/store/open.js';
import { storageTarget } from '../../sites/storage-config.js';
import type { JsonObject } from '../../sites/store/types.js';
import type { Site } from '../../sites/config.js';
import { type KeepDays, type OperationDetailSetting, keepDaysInForce, operationDetailProblems } from './retention.js';

/** A site as it was read from its configuration. */
export type PolicySite = Pick<Site, 'id' | 'configFile' | 'stateDir' | 'storageTarget'>;

interface Entry {
  stateDir?: unknown;
  storage?: { endpoint: string; bucket: string };
  operationDetails?: unknown;
}

/** Another folder or bucket under the same name is another site: nothing of it was shown. */
function refuseOtherPlaces({ stateDir, storage }: Entry, site: PolicySite): void {
  const folder = path.resolve(path.dirname(site.configFile), String(stateDir));
  if (folder !== site.stateDir) throw new Error(`the configuration names another state folder for site ${site.id} now`);
  const target = storage === undefined ? null : storageTarget(storage);
  if (target !== site.storageTarget) throw new Error(`the configuration names another storage for site ${site.id} now`);
}

function keepDaysOf(found: unknown, site: PolicySite): KeepDays {
  const { id } = site;
  if (typeof found !== 'object' || found === null) throw new Error(`the configuration has no site ${id} any more`);
  const entry = found as Entry;
  refuseOtherPlaces(entry, site);
  const { operationDetails: setting } = entry;
  const [problem] = operationDetailProblems(setting);
  if (problem !== undefined) throw new Error(`the setting of site ${id} cannot be read: ${problem}`);
  return keepDaysInForce(setting as OperationDetailSetting | undefined).value;
}

function storedEntry(db: DatabaseSync, id: string): unknown {
  const row = db.prepare('SELECT entry FROM sites WHERE id = ?').get(id);
  return row === undefined ? null : JSON.parse(String(row.entry));
}

/** The write lock is only held: the transaction changes nothing and is rolled back. */
function withStoredPolicy<T>(site: PolicySite, work: (keepDays: KeepDays) => T): T {
  const file = serverDatabaseFile(site.configFile);
  if (!existsSync(file)) throw new Error("the server's database of sites is missing");
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 200; BEGIN IMMEDIATE');
    try {
      return work(keepDaysOf(storedEntry(db, site.id), site));
    } finally {
      rollBack(db);
    }
  } finally {
    db.close();
  }
}

function listedEntry(raw: JsonObject, id: string): unknown {
  const { sites } = withLocalProjectDefaults(raw, true) as { sites?: unknown };
  return Array.isArray(sites) ? sites.find((site: { id?: unknown } | null) => site?.id === id) : undefined;
}

function needsWritableFolder(file: string): void {
  const folder = path.dirname(file);
  try {
    accessSync(folder, constants.W_OK);
  } catch {
    throw new Error(`the folder ${folder} cannot be written: the lock of the configuration file belongs there`);
  }
}

/** Does `work`, which must not wait for anything, by the setting as it is now. Throws when it cannot be read. */
export async function withPolicy<T>(site: PolicySite, work: (keepDays: KeepDays) => T): Promise<T> {
  const { id, configFile } = site;
  const { raw } = readServerFile(configFile);
  if (raw.siteStore !== undefined) return withStoredPolicy(site, work);
  const file = realpathSync(configFile); // the lock is beside the file itself, not beside a link to it
  needsWritableFolder(file);
  const read = async () => work(keepDaysOf(listedEntry(readServerFile(file).raw, id), site));
  return withFileLock(configLockOf(file), read, { waitMs: 0 });
}
