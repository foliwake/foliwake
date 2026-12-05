// The Pages screen of a site of any size: one folder of the tree, one page of a flat list, or a search
// at a time, each with the counts the screen shows. Reads only; the same `read` action as
// `channels.changes`, which reads the same releases.
import { requireSiteAccess } from '../grants.js';
import { procedure, router } from '../trpc.js';
import { readList, readTree, searchPages } from './read.js';
import { listInput, listSchema, searchInput, searchSchema, treeInput, treeSchema } from './schemas.js';

export const pagesRouter = router({
  /** One folder: its subfolders with their counts and a page of its pages; `/` adds what needs attention. */
  tree: procedure
    .input(treeInput)
    .output(treeSchema)
    .query(async ({ ctx, input }) => readTree(ctx.runtime, await requireSiteAccess(ctx, input.site, 'read'), input)),
  /** Every page in path order, a page of them at a time, with a total that holds while the releases do. */
  list: procedure
    .input(listInput)
    .output(listSchema)
    .query(async ({ ctx, input }) => readList(ctx.runtime, await requireSiteAccess(ctx, input.site, 'read'), input)),
  /** Pages whose title or path holds `q`, and the folders above them. */
  search: procedure
    .input(searchInput)
    .output(searchSchema)
    .query(async ({ ctx, input }) => searchPages(ctx.runtime, await requireSiteAccess(ctx, input.site, 'read'), input)),
});
