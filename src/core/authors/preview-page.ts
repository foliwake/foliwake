// `authors.previewPage` (the author extension's Preview): in one long operation of kind `preview`, the page's
// document is synced alone (a scoped sync of the source whose selected snapshot has the page), then the preview
// is rebuilt with that page only (channels.preview with `pages`). One such preview of a site at a time: a second
// waits for the first (a lock in the site's state folder), so two authors' clicks never refuse each other.
//
// `expect.preview` is optional: without it the page is previewed over the preview as it is when its turn
// comes (a preview of one page changes no other page). The sync is not linked to the operation: an operation
// that stops during it changed neither preview nor live, which is what recovery says (NOT_STARTED).
import path from 'node:path';

import { z } from 'zod';

import { isValidId } from '../../content/paths.js';
import { readPreviewPin } from '../../operations/content-operation.js';
import { FileLockBusy, withFileLock } from '../../shared/file-lock.js';
import type { CredentialedSite } from '../../sites/config.js';
import { previewHandler } from '../channels/preview.js';
import { previewWork } from '../channels/schemas.js';
import { refusal } from '../errors.js';
import { type Grant, requireGrant, requireSiteAccess } from '../grants.js';
import type { Handler, WorkContext } from '../operations/executor.js';
import { executorOf } from '../operations/executor-of.js';
import { engineError } from '../operations/engine-errors.js';
import { idempotencyKeySchema } from '../operations/schemas.js';
import type { Operation } from '../operations/schemas.js';
import type { Outcome } from '../operations/table.js';
import type { CoreRuntime } from '../runtime.js';
import { siteId, siteReleaseId } from '../release-ids.js';
import { scrubberFor } from '../scrub.js';
import { messageScrub } from '../message-scrub.js';
import { credentialedSite } from '../sites/settings.js';
import { coordinatorOptions } from '../sources/sync.js';
import { feedingItems } from './locate-run.js';

const pageId = z.string().refine(isValidId);
const expectPreview = z.strictObject({ preview: siteReleaseId.nullable() });

export const previewPageInput = z.strictObject({
  site: siteId,
  page: pageId,
  expect: expectPreview.optional(),
  idempotencyKey: idempotencyKeySchema.optional(),
});

/** What the operation stores: `mode` tells it from a `channels.preview` (operations/executor-of.ts). */
export const previewPageWork = z.strictObject({
  mode: z.literal('page-with-sync'),
  site: siteId,
  page: pageId,
  expect: expectPreview.nullable(),
});

/** How long a page preview waits for another one of the same site. */
const TURN_WAIT_MS = 120_000;

export const isPagePreview = (input: unknown): boolean =>
  (input as { mode?: unknown } | null)?.mode === 'page-with-sync';

export async function submitPreviewPage(
  ctx: { runtime: CoreRuntime; grant: Grant | null },
  input: z.output<typeof previewPageInput>,
): Promise<Operation> {
  const site = await requireSiteAccess(ctx, input.site, 'preview');
  if (!ctx.runtime.runContent)
    throw refusal('PREVIEW_UNAVAILABLE', 'refused', 'This server does not build previews through core.');
  const work = previewPageWork.parse({
    mode: 'page-with-sync',
    site: site.id,
    page: input.page,
    expect: input.expect ?? null,
  });
  return executorOf(ctx.runtime).submit({
    runtime: ctx.runtime,
    grant: requireGrant(ctx.grant),
    site,
    kind: 'preview',
    input: work,
    idempotencyKey: input.idempotencyKey ?? null,
  });
}

/** The page's item synced alone; the failed outcome when its source did not take it in, else null. */
async function syncPage(work: WorkContext, config: CredentialedSite, page: string): Promise<Outcome | null> {
  const [feeding] = await feedingItems(config, (item) => item.page_id === page);
  if (!feeding) return null; // a page of a working folder (or not synced yet): the preview reads it as it is
  work.stage(`syncing ${feeding.source.id}`);
  const { syncSource } = await import('../../sources/coordinator.js');
  const scope = { kind: 'items' as const, nativeIds: [feeding.item.native_id] };
  const result = await syncSource(config, feeding.source.id, {
    ...(await coordinatorOptions(work, config)),
    incremental: true,
    scope,
  });
  if (result.accepted) return null;
  const scrub = messageScrub(scrubberFor(work.site.privateValues));
  const why = result.code ?? result.status;
  const message = `The document was not taken in from its source (${why}): ${scrub(result.message)}`;
  return { state: 'failed', error: engineError(result.code ?? 'SOURCE_SYNC_FAILED', message) };
}

async function previewInTurn(work: WorkContext): Promise<Awaited<ReturnType<Handler>>> {
  const input = previewPageWork.parse(work.input);
  const config = await credentialedSite(work.runtime, work.site.id);
  const failed = await syncPage(work, config, input.page);
  if (failed) return { outcome: failed };
  const expected = input.expect ? input.expect.preview : await readPreviewPin(config);
  if (expected === undefined)
    throw refusal('PREVIEW_UNREADABLE', 'unavailable', 'The current preview of this site cannot be read; try again.');
  const preview = previewWork.parse({
    site: input.site,
    pages: [input.page],
    expect: { preview: expected },
    code: null,
  });
  return previewHandler({ ...work, input: preview });
}

export const previewPageHandler: Handler = async (work) => {
  const lock = path.join(work.settings.stateDir, 'authors-preview.lock');
  work.stage('waiting for its turn');
  return withFileLock(lock, () => previewInTurn(work), { waitMs: TURN_WAIT_MS }).catch((error: unknown) => {
    if (!(error instanceof FileLockBusy)) throw error;
    throw refusal('PREVIEW_BUSY', 'busy', 'Other previews of this site took too long; try again.');
  });
};
