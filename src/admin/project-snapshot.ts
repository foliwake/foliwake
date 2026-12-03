// The admin's view of a server whose sites are in its database: the file's settings and the stored sites,
// composed into the one shape every admin screen already reads, with a revision
// that moves when either changes. A save goes back through the validated writes
// of src/sites/site-writes.ts (the one core's sites.update uses), at the
// revisions this snapshot read: server settings to the file under the store's
// write lock, site entries to the store while the file is unchanged.
import { isDeepStrictEqual } from 'node:util';

import { ConfigError } from '../sites/config.js';
import { SiteWriteError, writeServerSettings, writeSites } from '../sites/site-writes.js';
import { serverSettingsOf, siteStoreSettingOf, storedSitesProblems } from '../sites/stored-project.js';
import { openSiteStore } from '../sites/store/open.js';
import type { SiteWrite } from '../sites/store/types.js';
import { type ConfigSnapshot, type JsonObject, conflict, isObject, readConfigFile, serializeConfig } from './config-file.js';
import { ApiError } from './errors.js';

/** The configuration as the admin reads it: the file, or the file with its stored sites. */
export async function readProjectSnapshot(file: string): Promise<ConfigSnapshot> {
  const snapshot = await readConfigFile(file);
  const setting = snapshot.exists && !snapshot.parseError ? siteStoreSettingOf(snapshot.raw, file) : null;
  if (!setting || !isObject(snapshot.raw) || snapshot.revision === null) return snapshot;
  const problems = storedSitesProblems(snapshot.raw);
  if (problems.length) return { ...snapshot, parseError: problems.join('; ') };
  const { revision, sites } = await openSiteStore(setting).list();
  const raw = { ...serverSettingsOf(snapshot.raw), sites: sites.map((site) => site.entry) };
  return {
    ...snapshot,
    raw,
    bytes: serializeConfig(raw),
    revision: `${snapshot.revision}+sites:${revision}`,
    stored: { fileRaw: snapshot.raw, fileRevision: snapshot.revision, sitesRevision: revision, siteRevisions: Object.fromEntries(sites.map((site) => [site.id, site.revision])) },
  };
}

// The file's settings as `raw` has them, in the file's key order, still naming the store.
function fileOf(fileRaw: JsonObject, raw: JsonObject): JsonObject {
  const next = serverSettingsOf(raw);
  const out: JsonObject = {};
  for (const key of Object.keys(fileRaw)) if (key === 'siteStore' || key in next) out[key] = key === 'siteStore' ? fileRaw.siteStore : next[key];
  for (const [key, value] of Object.entries(next)) if (!(key in out)) out[key] = value;
  return out;
}

function siteWritesOf(stored: NonNullable<ConfigSnapshot['stored']>, before: unknown[], after: unknown[]): SiteWrite[] {
  const id = (entry: unknown): string => (isObject(entry) ? String(entry.id) : '');
  for (const entry of before) if (!after.some((other) => id(other) === id(entry))) throw new ApiError(422, 'SITE_REMOVE_UNSUPPORTED', `Site "${id(entry)}" cannot be removed here.`);
  return after.filter(isObject).flatMap((entry): SiteWrite[] => {
    const previous = before.find((other) => id(other) === id(entry));
    if (previous !== undefined && isDeepStrictEqual(previous, entry)) return [];
    const revision = stored.siteRevisions[id(entry)];
    return [{ id: id(entry), entry, expect: revision === undefined ? { absent: true } : { revision } }];
  });
}

/** Saves a composed configuration; the new composed revision. One save changes the file's settings or sites, never both. */
export async function writeComposed(file: string, snapshot: ConfigSnapshot, raw: JsonObject, actor: string): Promise<string> {
  const stored = snapshot.stored as NonNullable<ConfigSnapshot['stored']>;
  const before = isObject(snapshot.raw) && Array.isArray(snapshot.raw.sites) ? snapshot.raw.sites : [];
  const writes = siteWritesOf(stored, before, Array.isArray(raw.sites) ? raw.sites : []);
  const fileNext = fileOf(stored.fileRaw, raw);
  const fileChanged = !isDeepStrictEqual(fileNext, stored.fileRaw);
  if (fileChanged && writes.length) throw new ApiError(422, 'CONFIG_MIXED_SAVE', 'Save the shared settings and the site settings separately.');
  const setting = siteStoreSettingOf(stored.fileRaw, file);
  if (!setting) throw new Error('a composed snapshot names a site store');
  const store = openSiteStore(setting);
  try {
    if (fileChanged) await writeServerSettings({ configFile: file, store, next: fileNext, expectedFileRevision: stored.fileRevision, basedOn: stored.sitesRevision });
    if (writes.length) await writeSites({ configFile: file, store, writes, actor, action: writes.some((write) => 'absent' in write.expect) ? 'create' : 'update' });
  } catch (error) {
    if (error instanceof SiteWriteError) throw conflict(snapshot.revision);
    if (error instanceof ConfigError) throw new ApiError(422, 'CONFIG_INVALID', error.problems[0] ?? 'The configuration is not valid.', { problems: error.problems });
    throw error;
  }
  return (await readProjectSnapshot(file)).revision ?? '';
}
