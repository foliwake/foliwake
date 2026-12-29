// The requests of a removal through the dashboard's two clients: core for the removal itself, and the admin's own jobs
// for the preview, as «Update preview» on Pages makes it, but without an update of any source before it.
import type { AdminApi } from '../../../api/client';
import { CoreClient } from '../../../api/core';
import { addStartedJob, siteJobs } from '../../../operations-store';
import type { RemovalServer } from './removal-run';

export function removalServer(api: AdminApi, site: string): RemovalServer {
  const core = new CoreClient(api);
  return {
    plan: (source) => core.removeSourcePlan(site, source),
    remove: (source, expect) => core.removeSource(site, source, expect),
    startPreview: async () => {
      const started = await api.preview(site, null, [], 'site');
      // Listed at once wherever the dashboard shows what runs.
      if (started?.job) addStartedJob(siteJobs(site), started.job);
      return started;
    },
    jobs: () => api.operations(site),
    operations: () => core.operations(site),
  };
}
