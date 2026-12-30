// The unfinished cancels and removals of old copies of a site. One whose process is gone (its lease ran out
// or its process ended) is settled by recovery before anything new is admitted: a replacement cancel or
// removal, or a new move onto storage it may still be writing. Recovery runs outside any transaction.
import { isAbandoned } from '../../operations/claims.js';
import { recoverSite } from '../../operations/recover.js';
import type { OperationKind } from '../../operations/schemas.js';
import { openOperationTable } from '../../operations/table.js';
import type { CoreSite } from '../../runtime.js';
import type { CoreContext } from '../../trpc.js';

const SIDE_KINDS: ReadonlySet<OperationKind> = new Set<OperationKind>([
  'site.cancel-storage-move',
  'site.remove-old-storage',
]);

/** The site's unfinished cancels and removals: how many are abandoned, how many still run. */
async function sideWorkOf(dbPath: string, siteId: string) {
  const table = await openOperationTable(dbPath);
  try {
    const rows = table.unfinished(siteId).filter((row) => SIDE_KINDS.has(row.operation.kind));
    const abandoned = rows.filter((row) => isAbandoned(row, Date.now())).length;
    return { abandoned, live: rows.length - abandoned };
  } finally {
    table.close();
  }
}

/** Settles abandoned cancels and removals of the site through recovery; answers whether one still runs. */
export async function settleSideWork(ctx: CoreContext, site: CoreSite): Promise<boolean> {
  const { dbPath } = await ctx.runtime.siteSettings(site.id);
  if ((await sideWorkOf(dbPath, site.id)).abandoned > 0) await recoverSite(ctx.runtime, site, { waitMs: null });
  return (await sideWorkOf(dbPath, site.id)).live > 0;
}
