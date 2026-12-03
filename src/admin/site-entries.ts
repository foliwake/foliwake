// CoreRuntime.siteEntries of the admin: the site database of its configuration when the file names
// one (`siteStore`), as the CLI runtime has it (src/cli/core-runtime.ts). Without it, core's site
// writes (`sources.disable|enable|add`) looked only in the file, which lists no stored site.
// The file is read on every call: the admin follows its configuration without a restart.
import type { SiteEntries } from '../core/runtime.js';
import { siteStoreSettingOf } from '../sites/stored-project.js';
import { readConfigFile } from './config-file.js';

const IN_FILE = 'the sites of this configuration are in its file';

async function storedEntries(configFile: string): Promise<SiteEntries | null> {
  const snapshot = await readConfigFile(configFile);
  if (!snapshot.exists || snapshot.parseError) return null;
  const setting = siteStoreSettingOf(snapshot.raw, configFile);
  if (!setting) return null;
  const { storeSiteEntries } = await import('../sites/store/entries.js');
  return storeSiteEntries({ configFile, setting });
}

async function requireStored(configFile: string): Promise<SiteEntries> {
  const entries = await storedEntries(configFile);
  if (!entries) throw new Error(IN_FILE);
  return entries;
}

export function adminSiteEntries(configFile: string): SiteEntries {
  return {
    available: async () => (await storedEntries(configFile)) !== null,
    get: async (siteId) => (await storedEntries(configFile))?.get(siteId) ?? null,
    history: async (siteId, limit) => (await storedEntries(configFile))?.history(siteId, limit) ?? [],
    update: async (siteId, entry, options) => (await requireStored(configFile)).update(siteId, entry, options),
    remove: async (siteId, options) => (await requireStored(configFile)).remove!(siteId, options),
  };
}
