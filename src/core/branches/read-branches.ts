// The work of `branches.list` and `branches.history`: reads, so a missing binding does not stop them.
import type { BranchManager } from '../../branches/index.js';
import { openSiteContext } from '../../operations/site-content.js';
import { branchPreviewUrl, siteBranchUrl } from '../../sites/branch-urls.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import { scrubberFor } from '../scrub.js';
import { credentialedSite } from '../sites/settings.js';

async function withBranches<T>(runtime: CoreRuntime, site: CoreSite, read: (branches: BranchManager, config: Awaited<ReturnType<typeof credentialedSite>>) => Promise<T>): Promise<T> {
  const config = await credentialedSite(runtime, site.id);
  const ctx = await openSiteContext(config);
  try {
    const branches = await ctx.openBranches({ requireBinding: false });
    try {
      return await read(branches, config);
    } finally {
      branches.close();
    }
  } finally {
    ctx.close();
  }
}

export function listBranches(runtime: CoreRuntime, site: CoreSite) {
  const scrub = scrubberFor(site.privateValues);
  return withBranches(runtime, site, async (branches, config) =>
    (await branches.list()).map((row) => ({
      ...row,
      sourceRevision: row.sourceRevision && scrub(row.sourceRevision),
      previewUrl: row.retired ? null : branchPreviewUrl(config, row.label),
      readableUrl: row.host && !row.retired ? branchPreviewUrl(config, row.host) : null,
      siteBranchUrl: row.retired ? null : siteBranchUrl(config, row.label, row.host),
    })),
  );
}

export function readBranchHistory(runtime: CoreRuntime, site: CoreSite, branch: string) {
  const scrub = scrubberFor(site.privateValues);
  return withBranches(runtime, site, async (branches, config) => {
    const history = await branches.history(branch);
    return {
      ...history,
      previewUrl: branchPreviewUrl(config, history.label),
      selections: history.selections.map((entry) => ({ ...entry, sourceRevision: entry.sourceRevision && scrub(entry.sourceRevision) })),
    };
  });
}
