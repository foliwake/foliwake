// The media catalog of a site: files by name, with versions, above the stored bytes. Reads need `media.read`,
// changes `media.write`; both are rights of people, never of a CI key.
import { procedure, router } from '../trpc.js';
import { openMedia } from './access.js';
import { tagsOf, treeOf } from './folders.js';
import { planCreate } from './placing.js';
import { getItem, listItems, requestState, resolveNames } from './read.js';
import {
  addVersionInput,
  changeSchema,
  createInput,
  createPlanInput,
  createPlanSchema,
  editInput,
  getInput,
  itemSchema,
  listInput,
  listSchema,
  moveInput,
  requestInput,
  requestSchema,
  resolveInput,
  resolvedSchema,
  restoreInput,
  tagsInput,
  tagsSchema,
  trashInput,
  treeInput,
  treeSchema,
} from './schemas.js';
import { restoreItem, trashItem } from './trash.js';
import { unusedItems } from './unused.js';
import { unusedInput, unusedSchema, usesInput, usesSchema } from './uses-schemas.js';
import { usesOf } from './uses.js';
import { addVersion, createItem, editItem, moveItem } from './write.js';

export const mediaRouter = router({
  /** A page of the items that fit the filters, in path order. */
  list: procedure
    .input(listInput)
    .output(listSchema)
    .query(async ({ ctx, input }) => listItems(await openMedia(ctx, input.site, 'read'), input)),
  /** One item, by its path, a former path or `~<id>`, with its versions. */
  get: procedure
    .input(getInput)
    .output(itemSchema)
    .query(async ({ ctx, input }) => getItem(await openMedia(ctx, input.site, 'read'), input.item)),
  /** The pages that show an item on the live site and in the preview, and which version each shows. */
  uses: procedure
    .input(usesInput)
    .output(usesSchema)
    .query(async ({ ctx, input }) => usesOf(ctx, input)),
  /** The items that no page of the live site or the preview shows. */
  unused: procedure
    .input(unusedInput)
    .output(unusedSchema)
    .query(async ({ ctx, input }) => unusedItems(ctx, input)),
  /** What the names in a page's `asset:` references mean now, for work on pages outside the server. */
  resolve: procedure
    .input(resolveInput)
    .output(resolvedSchema)
    .query(async ({ ctx, input }) => resolveNames(await openMedia(ctx, input.site, 'read'), input)),
  /** The subfolders of a folder, with what is below them. */
  tree: procedure
    .input(treeInput)
    .output(treeSchema)
    .query(async ({ ctx, input }) => treeOf(await openMedia(ctx, input.site, 'read'), input)),
  /** The tags in use, the most used first. */
  tags: procedure
    .input(tagsInput)
    .output(tagsSchema)
    .query(async ({ ctx, input }) => tagsOf(await openMedia(ctx, input.site, 'read'))),
  /** What `create` would meet for each file, by its path and hash, before a byte is sent. Writes nothing. */
  createPlan: procedure
    .input(createPlanInput)
    .output(createPlanSchema)
    .query(async ({ ctx, input }) => planCreate(await openMedia(ctx, input.site, 'write', 'read'), input)),
  /** What became of a change whose answer was lost. */
  request: procedure
    .input(requestInput)
    .output(requestSchema)
    .query(async ({ ctx, input }) => requestState(await openMedia(ctx, input.site, 'read'), input.request)),
  /** A new item over an uploaded file; the same file at the same path again changes nothing. */
  create: procedure
    .input(createInput)
    .output(changeSchema)
    .mutation(async ({ ctx, input }) => createItem(await openMedia(ctx, input.site, 'write'), input)),
  /** Another uploaded file as the item's current version. */
  addVersion: procedure
    .input(addVersionInput)
    .output(changeSchema)
    .mutation(async ({ ctx, input }) => addVersion(await openMedia(ctx, input.site, 'write'), input)),
  /** The title, alt text or tags of an item. */
  edit: procedure
    .input(editInput)
    .output(changeSchema)
    .mutation(async ({ ctx, input }) => editItem(await openMedia(ctx, input.site, 'write'), input)),
  /** Another path for an item; the path it had keeps naming it. */
  move: procedure
    .input(moveInput)
    .output(changeSchema)
    .mutation(async ({ ctx, input }) => moveItem(await openMedia(ctx, input.site, 'write'), input)),
  /** Puts an item that no page of the live site or the preview shows in the trash; nothing of it is removed. */
  trash: procedure
    .input(trashInput)
    .output(changeSchema)
    .mutation(async ({ ctx, input }) => trashItem(ctx, await openMedia(ctx, input.site, 'write'), input)),
  /** Takes an item out of the trash, with the names and versions it had. */
  restore: procedure
    .input(restoreInput)
    .output(changeSchema)
    .mutation(async ({ ctx, input }) => restoreItem(await openMedia(ctx, input.site, 'write'), input)),
});
