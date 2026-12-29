import { submitOperation } from '../operations/submit.js';
import { procedure, router } from '../trpc.js';
import { requireDetailKey } from './detail-rights.js';
import { readChanges, submitPublish } from './publish.js';
import { submitPreview } from './preview.js';
import { readRollbackChanges } from './rollback-changes.js';
import {
  changesInput,
  changesSchema,
  channelOperationSchema,
  previewInput,
  publishAnswerSchema,
  publishInput,
  rollbackChangesInput,
  rollbackChangesSchema,
  rollbackInput,
  unpreviewInput,
  unpublishInput,
} from './schemas.js';

export const channelsRouter = router({
  /** What publishing the preview the caller saw would change on live, page by page. */
  changes: procedure
    .input(changesInput)
    .output(changesSchema)
    .query(async ({ ctx, input }) => readChanges(ctx, input)),
  /** Puts pages of the reviewed preview live (`expect.preview` required). Answers the operation and its `select`. */
  publish: procedure
    .input(publishInput)
    .output(publishAnswerSchema)
    .mutation(async ({ ctx, input }) => publishAnswerSchema.parse(await submitPublish(ctx, input))),
  /** Rebuilds the preview from the selected sources (optionally against a pushed commit). Answers the operation. */
  preview: procedure
    .input(previewInput)
    .output(channelOperationSchema)
    .mutation(async ({ ctx, input }) => channelOperationSchema.parse(await submitPreview(ctx, input))),
  /** Removes pages from live. Answers the operation; `operations.wait` follows it. */
  unpublish: procedure
    .input(unpublishInput)
    .output(channelOperationSchema)
    .mutation(async ({ ctx, input }) => {
      if (input.includeRedirects) requireDetailKey(ctx);
      return channelOperationSchema.parse(await submitOperation(ctx, input, 'unpublish', 'publish.live'));
    }),
  /** Removes one page from the preview (by its path); live is unchanged. Answers the operation. */
  unpreview: procedure
    .input(unpreviewInput)
    .output(channelOperationSchema)
    .mutation(async ({ ctx, input }) =>
      channelOperationSchema.parse(await submitOperation(ctx, input, 'unpreview', 'preview')),
    ),
  /** What making an earlier site release live again would change on live now (pages and code). */
  rollbackChanges: procedure
    .input(rollbackChangesInput)
    .output(rollbackChangesSchema)
    .query(async ({ ctx, input }) => readRollbackChanges(ctx, input)),
  /** Makes an earlier site release live again, code and pages as they were, as a new release. */
  rollback: procedure
    .input(rollbackInput)
    .output(channelOperationSchema)
    .mutation(async ({ ctx, input }) =>
      channelOperationSchema.parse(await submitOperation(ctx, input, 'rollback', 'release.rollback')),
    ),
});
