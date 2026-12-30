// The plan of one source for the rows under the list, and why there is none when it cannot be read. No React here.
import type { CoreClient } from '../../../api/core';
import type { RemovePlan } from '../../../api/source-removal-types';
import { codeOf, planIn } from './answers';

/** How `sites.list` tells that the bucket of a site is not there (src/core/sites/read-list.ts). */
const NO_BUCKET = 'none (bucket not created yet)';

export interface PlanRead {
  /** Null: it could not be read. */
  plan: RemovePlan | null;
  /** The code of the failure. */
  code: string | null;
}

type PlanSource = Pick<CoreClient, 'removeSourcePlan'>;

export const readPlan = (core: PlanSource, site: string, source: string): Promise<PlanRead> =>
  core
    .removeSourcePlan(site, source)
    .then((answer) => ({ plan: planIn(answer, { site, source }), code: null }))
    .catch((error: unknown) => ({ plan: null, code: codeOf(error) }));

/**
 * Whether core says for certain that the storage of the site is not there, so no release of it can tell of a removal. A
 * bucket that is missing is told as `STORE_UNAVAILABLE` too, like an outage: only then the list of sites is asked.
 */
export async function isStorageAbsent(core: Pick<CoreClient, 'sites'>, site: string, code: string | null) {
  if (code === 'STORE_MISSING') return true;
  if (code !== 'STORE_UNAVAILABLE') return false;
  const answer = await core.sites().catch(() => null);
  return answer?.sites?.find(({ id }) => id === site)?.binding === NO_BUCKET;
}
