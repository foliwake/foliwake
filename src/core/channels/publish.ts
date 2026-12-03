// `channels.changes` and `channels.publish`: what the
// reviewed preview changes on live, and the publication of pages of exactly that preview.
// The publisher enforces `expect` (the preview, and its code against live) as for the CLI
// and the admin; the API always requires it, a client may only fill it in.
import { previewChanges } from '../../operations/preview-changes.js';
import { refusal } from '../errors.js';
import type { Grant } from '../grants.js';
import { requireGrant, requireSiteAccess } from '../grants.js';
import { executorOf } from '../operations/executor-of.js';
import type { Handler } from '../operations/executor.js';
import type { Operation } from '../operations/schemas.js';
import type { CoreRuntime } from '../runtime.js';
import { credentialsOfRuntime } from '../credentials/uses.js';
import { scrubberFor } from '../scrub.js';
import { credentialedSite } from '../sites/settings.js';
import { outcomeOf } from './publisher-work.js';
import { type changesInput, changesSchema, publishInput } from './schemas.js';
import type { z } from 'zod';

type Ctx = { runtime: CoreRuntime; grant: Grant | null };

export async function readChanges(ctx: Ctx, input: z.output<typeof changesInput>): Promise<z.output<typeof changesSchema>> {
  const site = await requireSiteAccess(ctx, input.site, 'read');
  const changes = await previewChanges(await credentialedSite(ctx.runtime, site.id));
  if (changes.preview !== input.preview) throw refusal('PREVIEW_CHANGED', 'conflict', 'The preview changed since you read it; preview again.');
  return changesSchema.parse(changes);
}

export async function submitPublish(ctx: Ctx, input: z.output<typeof publishInput>): Promise<Operation> {
  const site = await requireSiteAccess(ctx, input.site, 'publish.live');
  if (!ctx.runtime.runContent) throw refusal('PUBLISH_UNAVAILABLE', 'refused', 'This server does not publish through core.');
  const { idempotencyKey = null, ...request } = input;
  return executorOf(ctx.runtime).submit({ runtime: ctx.runtime, grant: requireGrant(ctx.grant), site, kind: 'publish', input: request, idempotencyKey });
}

export const publishHandler: Handler = async (work) => {
  const { pages, expect } = publishInput.parse(work.input);
  const scrub = scrubberFor(work.site.privateValues);
  const outcome = await work.runtime.runContent!(work.site.id, {
    kind: 'publish',
    pages,
    expect: { preview: expect.preview },
    requestedBy: work.principal,
    wait: true,
    linkIntent: (db, intent) => work.linkIntent(db, intent.operation_id),
    resync: { credentials: credentialsOfRuntime(work.runtime) },
  });
  const settled = outcomeOf(outcome.result, scrub, { warnings: outcome.warnings.map(scrub) });
  if (settled.state !== 'succeeded' || !outcome.refresh) return { outcome: settled };
  const delivery = outcome.refresh.state === 'pending' ? { state: 'pending' as const, reason: scrub(outcome.refresh.reason ?? 'not finished') } : { state: outcome.refresh.state === 'done' ? ('done' as const) : ('not_required' as const) };
  return { outcome: { ...settled, delivery } };
};
