// CoreRuntime.siteEntries over the site database: what core's sites.get/update/history use.
import type { Env } from '@foliwake/release-formats/brand';
import type { SiteEntries } from '../../core/runtime.js';
import { notifySiteChange } from '../notify.js';
import { writeSites } from '../site-writes.js';
import { type SiteStoreSetting, openSiteStore } from './open.js';

export function storeSiteEntries({ configFile, setting, env = process.env }: { configFile: string; setting: SiteStoreSetting; env?: Env }): SiteEntries {
  const store = () => openSiteStore(setting);
  return {
    available: async () => true,
    get: (siteId) => store().get(siteId),
    history: (siteId, limit) => store().history(siteId, limit),
    async update(siteId, entry, { expectRevision, actor }) {
      const { sites } = await writeSites({ configFile, store: store(), writes: [{ id: siteId, entry, expect: { revision: expectRevision } }], actor, action: 'update', env });
      return { revision: sites[siteId] as number };
    },
    async remove(siteId, { expectRevision, actor, details }) {
      const opened = store();
      const result = await opened.remove({ id: siteId, expectRevision, actor, details });
      if (result.ok) await notifySiteChange(opened);
      return result;
    },
  };
}
