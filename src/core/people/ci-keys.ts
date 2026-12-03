// `account.keys.create`, `account.keys.ci` and the CI half of `account.keys.revoke`: keys for a pipeline
// that releases code (src/http/ci-keys.ts). Only an admin of the whole organisation (or the
// installation) makes, lists or revokes them; a key names sites of that organisation only, and its
// role is `ci` there (src/core/permissions.ts). The key appears once, in the answer of `create`, and works
// for CI_KEY_DEFAULT_DAYS unless its maker names another time.
import { refusal } from '../errors.js';
import { type Grant, organizationOf, requireGrant, requireOrgAccess } from '../grants.js';
import { roleAllows } from '../permissions.js';
import type { CoreContext } from '../trpc.js';
import type { CiKeyView, People } from './port.js';
import { CI_KEY_DEFAULT_DAYS } from './schemas.js';

/** The organisations this grant administers whole: where it may manage CI keys. */
export function administeredOrgs(grant: Grant, people: People): string[] {
  const all = people.organizations().map((org) => org.id);
  if (grant.installation) return all;
  const admin = (org: string) =>
    grant.memberships.some((m) => m.org === org && m.sites === null && roleAllows(m.role, m.live, 'org.admin'));
  return all.filter(admin);
}

/** The sites of the organisation, or a refusal naming none of them. */
async function requireOwnSites(ctx: CoreContext, org: string, sites: readonly string[]): Promise<void> {
  const own = new Set((await ctx.runtime.sites()).filter((site) => organizationOf(site) === org).map((s) => s.id));
  if (sites.some((site) => !own.has(site))) {
    throw refusal('SITE_UNKNOWN', 'invalid', 'A named site is not a site of this organisation.');
  }
}

export async function createCiKey(
  ctx: CoreContext,
  people: People,
  input: { org?: string | undefined; sites: string[]; label: string; expiresInDays?: number | undefined },
): Promise<{ key: string; ciKey: CiKeyView }> {
  const org = requireOrgAccess(ctx.grant, input.org, 'org.admin');
  await requireOwnSites(ctx, org, input.sites);
  const expiresInDays = input.expiresInDays ?? CI_KEY_DEFAULT_DAYS;
  const { principal } = requireGrant(ctx.grant);
  return people.createCiKey({ org, sites: input.sites, label: input.label, expiresInDays }, principal);
}

export function listCiKeys(ctx: CoreContext, people: People): CiKeyView[] {
  return people.ciKeys(administeredOrgs(requireGrant(ctx.grant), people));
}

export function revokeCiKey(ctx: CoreContext, people: People, id: string): void {
  const org = people.ciKeyOrg(id);
  // An unknown key and one of another organisation read the same.
  if (org === null || !administeredOrgs(requireGrant(ctx.grant), people).includes(org)) {
    throw refusal('KEY_UNKNOWN', 'not_found', 'There is no such CI key.');
  }
  people.revokeCiKey(id, requireGrant(ctx.grant).principal);
}
