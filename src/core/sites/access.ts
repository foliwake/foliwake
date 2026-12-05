// `sites.access`: what the caller may do on one site, from the one role table (../permissions.ts). A
// client shows an action the caller may not take as disabled, with the reason, before the server would
// refuse it. The server still checks every call; this answer only describes the role.
import { z } from 'zod';

import { type Grant, membershipFor, requireSiteAccess } from '../grants.js';
import { ACTIONS, type Action, GRANT_ROLES, roleAllows } from '../permissions.js';
import { siteId } from '../release-ids.js';
import type { CoreRuntime } from '../runtime.js';

type Ctx = { runtime: CoreRuntime; grant: Grant | null };

const ACTION_NAMES = Object.keys(ACTIONS) as [Action, ...Action[]];

export const siteAccessInput = z.strictObject({ site: siteId });

export const siteAccessSchema = z.object({
  site: z.string(),
  /** Authority over the whole installation: every action. */
  installation: z.boolean(),
  /** The role of the membership that covers the site (null with installation authority alone). */
  role: z.enum(GRANT_ROLES).nullable(),
  /** A developer's live flag. */
  live: z.boolean(),
  /** Each action of the role table: whether this role may take it on this site. */
  actions: z.record(z.enum(ACTION_NAMES), z.boolean()),
});

export type SiteAccess = z.output<typeof siteAccessSchema>;

function actionsOf(allowed: (action: Action) => boolean): SiteAccess['actions'] {
  return Object.fromEntries(ACTION_NAMES.map((action) => [action, allowed(action)])) as SiteAccess['actions'];
}

export async function readSiteAccess(ctx: Ctx, input: z.output<typeof siteAccessInput>): Promise<SiteAccess> {
  const site = await requireSiteAccess(ctx, input.site, 'read');
  const grant = ctx.grant as Grant; // requireSiteAccess refused a missing grant
  const membership = membershipFor(grant, site);
  const role = membership?.role ?? null;
  const live = membership?.live ?? false;
  const allowed = (action: Action) => grant.installation || (role !== null && roleAllows(role, live, action));
  return { site: site.id, installation: grant.installation, role, live, actions: actionsOf(allowed) };
}
