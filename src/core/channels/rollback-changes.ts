// `channels.rollbackChanges`: what a rollback would change on live now, read before it is confirmed.
// Anyone who may read the site may ask; the rollback itself needs `release.rollback`.
import type { z } from 'zod';

import { rollbackChanges } from '../../operations/rollback-changes.js';
import { refusal } from '../errors.js';
import { type Grant, requireSiteAccess } from '../grants.js';
import type { CoreRuntime } from '../runtime.js';
import { credentialedSite } from '../sites/settings.js';
import { type rollbackChangesInput, rollbackChangesSchema } from './schemas.js';

type Ctx = { runtime: CoreRuntime; grant: Grant | null };

const PROBLEMS = {
  'not-live': () =>
    refusal('NOT_LIVE', 'refused', 'Nothing is live yet, so there is no earlier release to go back to.'),
  'unknown-target': () =>
    refusal('ROLLBACK_TARGET_UNKNOWN', 'not_found', 'That release is not a release of this site.'),
  'no-earlier': () =>
    refusal('ROLLBACK_NO_EARLIER', 'not_found', 'That release is the first one: there is no release before it.'),
} as const;

export async function readRollbackChanges(
  ctx: Ctx,
  input: z.output<typeof rollbackChangesInput>,
): Promise<z.output<typeof rollbackChangesSchema>> {
  const site = await requireSiteAccess(ctx, input.site, 'read');
  const target = 'to' in input ? { to: input.to } : { before: input.before };
  const changes = await rollbackChanges(await credentialedSite(ctx.runtime, site.id), target);
  if (typeof changes === 'string') throw PROBLEMS[changes]();
  return rollbackChangesSchema.parse(changes);
}
