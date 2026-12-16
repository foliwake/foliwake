// The work of `sites.adopt`: binds a site's existing bucket and state to its configuration.
// Publishes nothing; the answer leaves out the bucket and the paths (the bindings).
//
// It takes no `expect`: it only binds what is unbound, after checking the bucket's committed chain
// and the state directory, and is a no-op when both are bound to this site already.
import { z } from 'zod';

import { openSiteContext } from '../../operations/site-content.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import { scrubberFor } from '../scrub.js';
import { messageScrub } from '../message-scrub.js';
import { credentialedSite } from './settings.js';

export const siteAdoptInput = z.strictObject({ site: z.string().min(1) });

const chain = z.object({ generation: z.number(), siteRelease: z.string(), chainLength: z.number() });

export const siteAdoptSchema = z.object({
  site: z.string(),
  /** `adopted`: both bound now; `state_attached`: the bucket was bound, the state directory is now; `noop`: both were. */
  state: z.enum(['noop', 'adopted', 'state_attached']),
  message: z.string().nullable(),
  live: chain.nullable(),
  preview: chain.nullable(),
  /** Code releases whose provenance is unknown (recorded as unknown, not invented). */
  missingProvenance: z.object({ sourceRevision: z.array(z.string()), sourceRepository: z.array(z.string()) }).nullable(),
});

export async function adoptSite(runtime: CoreRuntime, site: CoreSite, principal: string): Promise<z.output<typeof siteAdoptSchema>> {
  const ctx = await openSiteContext(await credentialedSite(runtime, site.id));
  try {
    const result = await ctx.adopt({ requestedBy: principal });
    const scrub = scrubberFor(site.privateValues);
    const chainOf = (head: { generation: number; siteRelease: string; chainLength: number } | null | undefined) => (head ? { generation: head.generation, siteRelease: head.siteRelease, chainLength: head.chainLength } : null);
    return {
      site: result.site,
      state: result.state,
      message: result.message === undefined ? null : messageScrub(scrub)(result.message),
      live: chainOf(result.live),
      preview: chainOf(result.preview),
      missingProvenance: result.missingProvenance ?? null,
    };
  } finally {
    ctx.close();
  }
}
