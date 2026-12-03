// Who may do what. Every way in becomes a grant, and an operation applies one
// check to it, whoever came. There is no active organisation: the right to a
// site is the right to the organisation that owns it.
import { z } from 'zod';

import { DEFAULT_ORG } from '../sites/org.js';
import { refusal } from './errors.js';
import { type Action, GRANT_ROLES, roleAllows } from './permissions.js';
import type { CoreRuntime, CoreSite } from './runtime.js';

export const membershipSchema = z.object({
  org: z.string(),
  role: z.enum(GRANT_ROLES),
  /** A developer may release to live. */
  live: z.boolean(),
  /** Only these sites of the organisation; null: all of them. */
  sites: z.array(z.string()).nullable(),
});

export const grantSchema = z.object({
  principal: z.string(),
  /** Authority over the whole installation. */
  installation: z.boolean(),
  memberships: z.array(membershipSchema),
});

export type Membership = z.infer<typeof membershipSchema>;

export type Grant = z.infer<typeof grantSchema>;


export const OPERATOR_GRANT: Grant = { principal: 'operator:cli', installation: true, memberships: [] };

/** What each first-party service may do, stated here and nowhere else. */
export const SERVICE_GRANTS = {
  'service:integration': { principal: 'service:integration', installation: false, memberships: [{ org: DEFAULT_ORG, role: 'author', live: false, sites: null }] },
} satisfies Record<string, Grant>;

export function organizationOf(site: Pick<CoreSite, 'org'>): string {
  return site.org ?? DEFAULT_ORG;
}

export function membershipFor({ memberships }: Grant, site: Pick<CoreSite, 'id' | 'org'>): Membership | null {
  const org = organizationOf(site);
  return memberships.find((m) => m.org === org && (m.sites === null || m.sites.includes(site.id))) ?? null;
}

/** Whether the grant may act on the site at all: installation authority, or a membership that covers it. */
export function mayAccess(grant: Grant, site: Pick<CoreSite, 'id' | 'org'>): boolean {
  return grant.installation || membershipFor(grant, site) !== null;
}

export function requireGrant(grant: Grant | null): Grant {
  if (grant == null) throw refusal('UNAUTHORIZED', 'unauthorized', 'This operation needs a grant.');
  return grant;
}

/** The site this grant may do `action` on, or the refusal. */
export async function requireSiteAccess({ runtime, grant }: { runtime: CoreRuntime; grant: Grant | null }, siteId: string, action: Action): Promise<CoreSite> {
  const granted = requireGrant(grant);
  const site = (await runtime.sites()).find((candidate) => candidate.id === siteId);
  if (site == null) throw refusal('SITE_UNKNOWN', 'not_found', 'There is no such site.');
  if (granted.installation) return site;
  const membership = membershipFor(granted, site);
  if (membership == null) throw refusal('FORBIDDEN', 'forbidden', 'This grant does not cover the organisation that owns this site.');
  if (!roleAllows(membership.role, membership.live, action)) throw refusal('ROLE_FORBIDS', 'forbidden', 'The role of this grant in the organisation does not allow this operation.');
  return site;
}

/**
 * The organisation this grant may do `action` in, for what names no site yet (`sites.create`):
 * installation authority, or a membership of that organisation over all its sites whose role allows it.
 * `org` absent: the only organisation where the grant may do it (the installation: the default one).
 */
export function requireOrgAccess(grant: Grant | null, org: string | undefined, action: Action): string {
  const granted = requireGrant(grant);
  if (org === undefined) {
    if (granted.installation) return DEFAULT_ORG;
    const allowed = granted.memberships.filter((m) => m.sites === null && roleAllows(m.role, m.live, action));
    if (allowed.length === 1) return allowed[0].org;
    if (allowed.length === 0) throw refusal(granted.memberships.length ? 'ROLE_FORBIDS' : 'FORBIDDEN', 'forbidden', 'This grant may not do this in any organisation.');
    throw refusal('ORG_REQUIRED', 'invalid', 'This grant may do this in several organisations; name one.');
  }
  if (granted.installation) return org;
  const memberships = granted.memberships.filter((m) => m.org === org);
  if (memberships.length === 0) throw refusal('FORBIDDEN', 'forbidden', 'This grant does not cover this organisation.');
  if (!memberships.some((m) => m.sites === null && roleAllows(m.role, m.live, action))) throw refusal('ROLE_FORBIDS', 'forbidden', 'The role of this grant in the organisation does not allow this operation.');
  return org;
}

/** The organisation when the grant may do `action` there with any of its memberships (narrowed ones too), or the installation. */
export function requireOrgMember(grant: Grant | null, org: string, action: Action): string {
  const granted = requireGrant(grant);
  if (granted.installation) return org;
  const memberships = granted.memberships.filter((m) => m.org === org);
  if (memberships.length === 0) throw refusal('FORBIDDEN', 'forbidden', 'This grant does not cover this organisation.');
  if (!memberships.some((m) => roleAllows(m.role, m.live, action))) throw refusal('ROLE_FORBIDS', 'forbidden', 'The role of this grant in the organisation does not allow this operation.');
  return org;
}
