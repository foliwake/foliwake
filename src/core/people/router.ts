// Organisations, their members and invitations, and the signed-in account's own
// CLI keys. The actor of every change is the grant's
// principal; the accounts database writes it to the audit.
import { type CoreError, refusal } from '../errors.js';
import { organizationOf, requireGrant, requireOrgAccess, requireOrgMember } from '../grants.js';
import type { Grant } from '../grants.js';
import { procedure, router } from '../trpc.js';
import type { CoreContext } from '../trpc.js';
import { type MembershipValue, type People, PeopleError } from './port.js';
import { createCiKey, listCiKeys, revokeCiKey } from './ci-keys.js';
import {
  ciKeyCreateInput,
  ciKeyCreatedSchema,
  ciKeysSchema,
  invitationInput,
  invitationSentSchema,
  invitationsSchema,
  inviteInput,
  keyInput,
  keysSchema,
  meSchema,
  memberRemoveInput,
  memberSchema,
  memberUpdateInput,
  membersSchema,
  orgCreateInput,
  orgInput,
  organizationsSchema,
  revokedSchema,
} from './schemas.js';

const CATEGORY: Record<PeopleError['code'], CoreError['category']> = {
  NO_ORGANIZATION: 'not_found',
  MEMBER_UNKNOWN: 'not_found',
  MEMBERSHIP_CHANGED: 'conflict',
  LAST_ADMIN: 'refused',
  ALREADY_MEMBER: 'conflict',
  ALREADY_INVITED: 'conflict',
  INVALID_EMAIL: 'invalid',
  INVITATION_UNKNOWN: 'not_found',
  KEY_UNKNOWN: 'not_found',
  INVITATIONS_LIMITED: 'busy',
  ORGANIZATION_EXISTS: 'conflict',
};

function peopleOf(ctx: CoreContext): People {
  if (!ctx.runtime.people) throw refusal('ACCOUNTS_UNAVAILABLE', 'refused', 'This server has no accounts.');
  return ctx.runtime.people;
}

/** The work, its refusals of the accounts database turned into core's (their texts are fixed). */
async function people<T>(ctx: CoreContext, work: (people: People) => T | Promise<T>): Promise<T> {
  const directory = peopleOf(ctx);
  try {
    return await work(directory);
  } catch (error) {
    if (error instanceof PeopleError) throw refusal(error.code, CATEGORY[error.code], error.message);
    throw error;
  }
}

/** The account the grant is, or a refusal: keys and the account screen belong to a person. */
function accountOf(grant: Grant | null): string {
  const { principal } = requireGrant(grant);
  if (!principal.startsWith('account:')) throw refusal('NO_ACCOUNT', 'refused', 'This grant is not an account.');
  return principal.slice('account:'.length);
}

/** A narrowing names sites of this organisation only. */
async function checkSites(ctx: CoreContext, org: string, value: MembershipValue): Promise<void> {
  if (value.sites === null) return;
  const own = new Set((await ctx.runtime.sites()).filter((site) => organizationOf(site) === org).map((site) => site.id));
  if (value.sites.some((site) => !own.has(site))) throw refusal('SITE_UNKNOWN', 'invalid', 'A named site is not a site of this organisation.');
}

/**
 * Organisations are made by the installation only (no open sign-up);
 * an account that makes one becomes its admin, the server's operator makes one without members.
 */
function createOrganization(ctx: CoreContext, input: { id: string; name: string }) {
  const grant = requireGrant(ctx.grant);
  if (!grant.installation) {
    throw refusal('INSTALLATION_REQUIRED', 'forbidden', "Only the installation's owner may create organisations.");
  }
  const admin = grant.principal.startsWith('account:') ? grant.principal.slice('account:'.length) : null;
  return people(ctx, (directory) => {
    const created = directory.createOrganization({ ...input, admin }, grant.principal);
    return { ...created, membership: admin ? { role: 'admin' as const, live: false, sites: null } : null };
  });
}

const orgRouter = router({
  /** A new organisation (the installation only); its creator's account is its admin. */
  create: procedure
    .input(orgCreateInput)
    .output(organizationsSchema.element)
    .mutation(({ ctx, input }) => createOrganization(ctx, input)),
  /** The organisations of the grant with its membership there; the installation sees all. */
  list: procedure.output(organizationsSchema).query(({ ctx }) =>
    people(ctx, (directory) => {
      const grant = requireGrant(ctx.grant);
      return directory.organizations().flatMap(({ id, name }) => {
        const membership = grant.memberships.find((m) => m.org === id);
        if (!membership && !grant.installation) return [];
        return [{ id, name, membership: membership ? { role: membership.role, live: membership.live, sites: membership.sites } : null }];
      });
    }),
  ),
  members: router({
    list: procedure
      .input(orgInput)
      .output(membersSchema)
      .query(({ ctx, input }) => people(ctx, (directory) => directory.members(requireOrgMember(ctx.grant, input.org, 'org.members.read')))),
    update: procedure
      .input(memberUpdateInput)
      .output(memberSchema)
      .mutation(async ({ ctx, input }) => {
        const org = requireOrgAccess(ctx.grant, input.org, 'org.admin');
        await checkSites(ctx, org, input.value);
        return people(ctx, (directory) => directory.updateMember(org, input.account, input.value, input.expect, requireGrant(ctx.grant).principal));
      }),
    remove: procedure
      .input(memberRemoveInput)
      .mutation(({ ctx, input }) => {
        const org = requireOrgAccess(ctx.grant, input.org, 'org.admin');
        return people(ctx, (directory) => directory.removeMember(org, input.account, input.expect, requireGrant(ctx.grant).principal));
      }),
  }),
  invitations: router({
    list: procedure
      .input(orgInput)
      .output(invitationsSchema)
      .query(({ ctx, input }) => people(ctx, (directory) => directory.invitations(requireOrgAccess(ctx.grant, input.org, 'org.admin')))),
    create: procedure
      .input(inviteInput)
      .output(invitationSentSchema)
      .mutation(async ({ ctx, input }) => {
        const org = requireOrgAccess(ctx.grant, input.org, 'org.admin');
        await checkSites(ctx, org, input.value);
        return people(ctx, (directory) => directory.invite(org, input.email, input.value, requireGrant(ctx.grant).principal));
      }),
    revoke: procedure
      .input(invitationInput)
      .mutation(({ ctx, input }) => {
        const org = requireOrgAccess(ctx.grant, input.org, 'org.admin');
        return people(ctx, (directory) => directory.revokeInvitation(org, input.invitation, requireGrant(ctx.grant).principal));
      }),
    resend: procedure
      .input(invitationInput)
      .output(invitationSentSchema)
      .mutation(({ ctx, input }) => {
        const org = requireOrgAccess(ctx.grant, input.org, 'org.admin');
        return people(ctx, (directory) => directory.resendInvitation(org, input.invitation, requireGrant(ctx.grant).principal));
      }),
  }),
});

/** A CLI key of the account, or a CI key of an organisation the grant administers. */
function revokeKey(ctx: CoreContext, directory: People, key: string): void {
  if (key.startsWith('ci_')) return revokeCiKey(ctx, directory, key);
  directory.revokeKey(accountOf(ctx.grant), key);
}

const accountRouter = router({
  /** Who the grant is: its account (null for the server's operator) and whether it holds installation authority. */
  me: procedure.output(meSchema).query(({ ctx }) => {
    const grant = requireGrant(ctx.grant);
    if (!grant.principal.startsWith('account:')) return { account: null, installation: grant.installation };
    return people(ctx, (directory) => ({ account: directory.account(accountOf(grant)), installation: grant.installation }));
  }),
  keys: router({
    list: procedure.output(keysSchema).query(({ ctx }) => people(ctx, (directory) => directory.keys(accountOf(ctx.grant)))),
    revoke: procedure
      .input(keyInput)
      .mutation(({ ctx, input }) => people(ctx, (directory) => revokeKey(ctx, directory, input.key))),
    /** A CI key for code releases of named sites (./ci-keys.ts); the key is in this answer only. */
    create: procedure
      .input(ciKeyCreateInput)
      .output(ciKeyCreatedSchema)
      .mutation(({ ctx, input }) => people(ctx, (directory) => createCiKey(ctx, directory, input))),
    /** The CI keys of the organisations the grant administers. */
    ci: procedure.output(ciKeysSchema).query(({ ctx }) => people(ctx, (directory) => listCiKeys(ctx, directory))),
    revokeAll: procedure.output(revokedSchema).mutation(({ ctx }) => people(ctx, (directory) => ({ revoked: directory.revokeAllKeys(accountOf(ctx.grant)) }))),
  }),
});

export { accountRouter, orgRouter };
