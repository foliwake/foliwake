// `channels.changes` and `channels.publish`: what the
// reviewed preview changes on live, and the publication of pages of exactly that preview.
// The publisher enforces `expect` (the preview, and its code against live) as for the CLI
// and the admin; the API always requires it, a client may only fill it in.
import { previewChanges } from '../../operations/preview-changes.js';
import { openStore } from '../../store/index.js';
import { refusal } from '../errors.js';
import { requireGrant, requireSiteAccess } from '../grants.js';
import { runsContent } from '../runtime.js';
import { executorOf } from '../operations/executor-of.js';
import type { Handler } from '../operations/executor.js';
import type { Operation } from '../operations/schemas.js';
import type { CoreContext } from '../trpc.js';
import { credentialsOfRuntime } from '../credentials/uses.js';
import { scrubberFor } from '../scrub.js';
import { messageScrub } from '../message-scrub.js';
import { credentialedSite } from '../sites/settings.js';
import { detailedChanges, previewChanged } from './change-detail.js';
import { isDetailKey, requireDetailKey } from './detail-rights.js';
import { outcomeOf } from './publisher-work.js';
import type { changesInput, publishAnswerSchema, publishInput } from './schemas.js';
import { changesSchema, publishWork } from './schemas.js';
import { selectedChanges, selectedWork } from './select.js';
import type { z } from 'zod';

type Ctx = Pick<CoreContext, 'runtime' | 'grant' | 'keyMayCall'>;

export async function readChanges(
  ctx: Ctx,
  input: z.output<typeof changesInput>,
): Promise<z.output<typeof changesSchema>> {
  const site = await requireSiteAccess(ctx, input.site, 'read');
  if (input.detail) {
    requireDetailKey(ctx);
    const config = await credentialedSite(ctx.runtime, site.id);
    const reads = { ctx, runtime: ctx.runtime, site, config, store: openStore(config.store) };
    return changesSchema.parse(await detailedChanges(reads, input));
  }
  if (input.select) return selectedChanges(ctx.runtime, site, { preview: input.preview, select: input.select });
  const { collections, ...changes } = await previewChanges(await credentialedSite(ctx.runtime, site.id));
  if (changes.preview !== input.preview) throw previewChanged();
  // Waiting records are named by their keys, which a key that may only work on pages reads nowhere else.
  return changesSchema.parse({ ...changes, ...(collections && isDetailKey(ctx) ? { collections } : {}) });
}

type PublishAnswer = z.output<typeof publishAnswerSchema>;

export async function submitPublish(
  ctx: Ctx,
  input: z.output<typeof publishInput>,
): Promise<Operation | PublishAnswer> {
  const site = await requireSiteAccess(ctx, input.site, 'publish.live');
  // Redirects and collections are of the whole site: a key that may only work on pages publishes neither.
  if (input.includeRedirects || input.collections) requireDetailKey(ctx);
  if (!runsContent(ctx.runtime, 'publish'))
    throw refusal('PUBLISH_UNAVAILABLE', 'refused', 'This server does not publish through core.');
  const { idempotencyKey = null, ...request } = input;
  const grant = requireGrant(ctx.grant);
  const submission = { runtime: ctx.runtime, grant, site, kind: 'publish' as const, idempotencyKey };
  if (!request.select) return executorOf(ctx.runtime).submit({ ...submission, input: request });
  // The retry key is checked against the request; the input stored is the pages it resolved to.
  const work = await selectedWork(ctx.runtime, site, { ...request, select: request.select }, idempotencyKey);
  const operation = await executorOf(ctx.runtime).submit({ ...submission, input: work, request });
  return { ...operation, selected: work.selected ?? [] };
}

export const publishHandler: Handler = async (work) => {
  const { pages, expect, ...options } = publishWork.parse(work.input);
  const scrub = scrubberFor(work.site.privateValues);
  const outcome = await work.runtime.runContent!(work.site.id, {
    kind: 'publish',
    ...(expect.live ? { expectLive: expect.live } : {}),
    ...(options.redirectReview ? { redirectReview: options.redirectReview } : {}),
    ...(options.includeRedirects ? { includeRedirects: true } : {}),
    ...(options.acceptRedirectOmissions ? { acceptRedirectOmissions: true } : {}),
    ...(options.collections ? { collections: options.collections } : {}),
    pages,
    expect: { preview: expect.preview },
    requestedBy: work.principal,
    wait: true,
    linkIntent: (db, intent) => work.linkIntent(db, intent.operation_id),
    resync: { credentials: credentialsOfRuntime(work.runtime) },
  });
  const scrubMessage = messageScrub(scrub);
  const settled = outcomeOf(outcome.result, scrub, { warnings: outcome.warnings.map(scrubMessage) });
  if (settled.state !== 'succeeded' || !outcome.refresh) return { outcome: settled };
  const { state, reason } = outcome.refresh;
  if (state === 'pending') {
    const delivery = { state, reason: scrubMessage(reason ?? 'not finished') } as const;
    return { outcome: { ...settled, delivery } };
  }
  const delivery = { state: state === 'done' ? ('done' as const) : ('not_required' as const) };
  return { outcome: { ...settled, delivery } };
};
