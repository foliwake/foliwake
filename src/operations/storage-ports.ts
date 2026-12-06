// The runtime ports a storage move needs (CoreRuntime.candidateSiteSettings, localStorageHome), the same
// for the CLI's runtime and the admin's: both read the configuration file that lists the site.
import type { CoreRuntime } from '../core/runtime.js';

type StoragePorts = Required<Pick<CoreRuntime, 'candidateSiteSettings' | 'localStorageHome'>>;

/**
 * `configFileOf`: the configuration file of a site this runtime lists. `localStorageRoot`: the installation's
 * own storage folder (`file:` endpoint) when it has one, for a move onto this server's disk.
 */
export function storagePorts(
  configFileOf: (siteId: string) => Promise<string>,
  siteOf: (siteId: string) => Promise<{ id: string; org?: string | undefined }>,
  localStorageRoot: string | null = null,
): StoragePorts {
  return {
    async candidateSiteSettings(siteId, entry) {
      const { candidateSiteSettings } = await import('../sites/candidate-settings.js');
      return candidateSiteSettings(await configFileOf(siteId), siteId, entry);
    },
    async localStorageHome(siteId) {
      const { localStoragePlace } = await import('../sites/candidate-settings.js');
      return localStoragePlace(await configFileOf(siteId), await siteOf(siteId), localStorageRoot);
    },
  };
}
