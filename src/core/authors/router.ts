// What an author does from a document (the browser extension, the preview host): see it as a page now, find
// the pages it feeds, and preview one of them.
import { requireGrant, requireSiteAccess } from '../grants.js';
import { channelOperationSchema } from '../channels/schemas.js';
import { procedure, router } from '../trpc.js';
import { locatePages } from './locate-run.js';
import { locateInput, locateSchema } from './locate-schema.js';
import { previewPageInput, submitPreviewPage } from './preview-page.js';
import { viewInput, viewMediaInput, viewMediaSchema, viewSchema } from './schemas.js';
import { viewDocument, viewImage } from './view.js';
import { readEditorFile } from './editor-file.js';
import { editorFileInput, editorFileSchema } from './schemas.js';

export const authorsRouter = router({
  /** One opaque authoring-tool file of the site's current live code release (base64). */
  editorFile: procedure
    .input(editorFileInput)
    .output(editorFileSchema)
    .query(async ({ ctx, input }) => {
      await requireSiteAccess(ctx, input.site, 'preview');
      return readEditorFile(ctx.runtime, input);
    }),
  /** One source document compiled now with the live code, never stored: the HTML and its problems. */
  view: procedure
    .input(viewInput)
    .output(viewSchema)
    .query(async ({ ctx, input }) =>
      viewDocument(ctx.runtime, await requireSiteAccess(ctx, input.site, 'preview'), input),
    ),
  /** An image of a recent view of the document (base64), while its handle is fresh. */
  viewMedia: procedure
    .input(viewMediaInput)
    .output(viewMediaSchema)
    .query(async ({ ctx, input }) =>
      viewImage(ctx.runtime, await requireSiteAccess(ctx, input.site, 'preview'), input),
    ),
  /** The pages a source document feeds, or the page a preview or live address shows, on the sites of the grant. */
  locate: procedure
    .input(locateInput)
    .output(locateSchema)
    .query(async ({ ctx, input }) => locatePages(ctx.runtime, requireGrant(ctx.grant), input)),
  /** Syncs one page's document and previews that page alone. Answers the operation (kind `preview`). */
  previewPage: procedure
    .input(previewPageInput)
    .output(channelOperationSchema)
    .mutation(async ({ ctx, input }) => channelOperationSchema.parse(await submitPreviewPage(ctx, input))),
});
