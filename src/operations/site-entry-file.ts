// One site's entry in a project file, read and replaced whole for core (`sources.add`), by the
// dashboard's own path: the file's revision (sha256 of its bytes), the whole file checked by the
// loader, an atomic replace that refuses when the revision moved (src/admin/config-file.ts).
// A site kept in the site database is written through CoreRuntime.siteEntries instead.
import type { Env } from '@foliwake/release-formats/brand';

import { isObject, readConfigFile, revisionOf, serializeConfig, writeConfigAtomic } from '../admin/config-file.js';
import { ApiError } from '../admin/errors.js';
import type { SiteEntryFile } from '../core/runtime.js';
import { parseProjectConfig } from '../sites/config.js';
import type { JsonObject } from '../sites/store/types.js';

export class SiteEntryConflict extends Error {
  constructor() {
    super('the configuration file changed since its revision was read');
    this.name = 'SiteEntryConflict';
  }
}

async function snapshotOf(file: string) {
  const snapshot = await readConfigFile(file);
  if (!snapshot.exists || snapshot.parseError || !isObject(snapshot.raw)) return null;
  return { raw: snapshot.raw, revision: snapshot.revision };
}

const sitesOf = (raw: JsonObject): JsonObject[] => (Array.isArray(raw.sites) ? raw.sites.filter(isObject) : []);

function replaced(raw: JsonObject, siteId: string, entry: JsonObject): JsonObject {
  return { ...raw, sites: sitesOf(raw).map((site) => (site.id === siteId ? entry : site)) };
}

async function writeChecked(file: string, raw: JsonObject, expectRevision: string, env: Env): Promise<string> {
  await parseProjectConfig({ raw, file, env }); // a ConfigError names what the loader refuses
  const bytes = serializeConfig(raw);
  try {
    await writeConfigAtomic(file, bytes, { expectedRevision: expectRevision });
  } catch (error) {
    if (error instanceof ApiError && error.code === 'CONFIG_CONFLICT') throw new SiteEntryConflict();
    throw error;
  }
  return revisionOf(bytes);
}

/** The entries of the sites a project file lists; `fileOf` names the file a site is in. */
export function fileSiteEntries(fileOf: (siteId: string) => Promise<string>, env: Env = process.env): SiteEntryFile {
  return {
    async read(siteId) {
      const snapshot = await snapshotOf(await fileOf(siteId));
      const entry = snapshot ? sitesOf(snapshot.raw).find((site) => site.id === siteId) : undefined;
      return snapshot && entry && snapshot.revision ? { entry, revision: snapshot.revision } : null;
    },
    async write(siteId, entry, { expectRevision }) {
      const file = await fileOf(siteId);
      const snapshot = await snapshotOf(file);
      if (!snapshot || snapshot.revision !== expectRevision) throw new SiteEntryConflict();
      return { revision: await writeChecked(file, replaced(snapshot.raw, siteId, entry), expectRevision, env) };
    },
  };
}
