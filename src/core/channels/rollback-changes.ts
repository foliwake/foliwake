// `channels.rollbackChanges`: what a rollback would change on live now, read before it is confirmed.
// Anyone who may read the site may ask; the rollback itself needs `release.rollback`.
import type { z } from 'zod';

import { comparePages, rollbackPair } from '../../operations/rollback-changes.js';
import { openStoreToRead } from '../../store/index.js';
import { paged, scope, version } from '../redirects/list-cache.js';
import { windowOf } from '../redirects/page.js';
import { compareRollback } from '../redirects/rollback.js';
import { mayDo } from './detail-rights.js';
import { refusal } from '../errors.js';
import { type Grant, requireGrant, requireSiteAccess } from '../grants.js';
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
  const config = await credentialedSite(ctx.runtime, site.id);
  const store = openStoreToRead(config.store);
  const pair = await rollbackPair(store, target);
  if (typeof pair === 'string') throw PROBLEMS[pair]();
  if (!pair.current.redirects && !pair.target.redirects && !input.cursor) {
    return rollbackChangesSchema.parse(await comparePages(store, pair));
  }
  const allowed = mayDo(requireGrant(ctx.grant), site, 'preview');
  const pin = [site.id, pair.live, pair.to, target, version(pair.current), version(pair.target)];
  const key = [scope(ctx, site, config), allowed, pin];
  const result = await paged('rollback', input, key, async () => {
    const plan = await comparePages(store, pair);
    const { rows, bytes, complete, changes } = await compareRollback(store, plan, site.privateValues, allowed);
    const summary = rollbackChangesSchema.parse(plan);
    return { summary, rows, bytes, complete, changes };
  });
  const { changes, complete, summary } = result;
  const { page, ...counts } = windowOf(result.rows, input, ['rollback', pin, complete]);
  return { ...summary, redirects: { changes, complete, rows: page, ...counts } };
}
