// The requests of a removal: core for the removal and its preview, and the admin's own jobs only to see one that is
// made already («Update preview» on Pages).
import type { AdminApi } from '../../../api/client';
import { CoreClient } from '../../../api/core';
import type { RemovalServer } from './removal-run';

export function removalServer(api: AdminApi, site: string): RemovalServer {
  const core = new CoreClient(api);
  return {
    plan: (source) => core.removeSourcePlan(site, source),
    remove: (source, expect) => core.removeSource(site, source, expect),
    startPreview: (expected) => core.previewEveryPage(site, expected),
    operation: (id) => core.operation(site, id),
    jobs: () => api.operations(site),
    operations: () => core.operations(site),
  };
}
