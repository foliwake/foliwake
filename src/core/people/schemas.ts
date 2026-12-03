// The contract of `org.*` and `account.*`.
import { z } from 'zod';

import { GRANT_ROLES, ROLES } from '../permissions.js';
import { CREATED_SITE_ID } from '../sites/create-schema.js';

const org = z.string().min(1).max(64);
const accountId = z.string().regex(/^acc_[0-9a-f]{24}$/);
const sites = z.array(z.string().min(1).max(64)).min(1).max(200).nullable();

export const membershipValue = z.strictObject({ role: z.enum(ROLES), live: z.boolean(), sites });

export const orgInput = z.strictObject({ org });

/**
 * A new organisation's id: as a created site's (src/core/sites/create-schema.ts), so that `<branch>--<site>--<org>`
 * hosts and `<org>` bucket names can hold it.
 */
export const orgCreateInput = z.strictObject({
  id: z.string().regex(CREATED_SITE_ID),
  name: z.string().trim().min(1).max(100),
});

export const organizationsSchema = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    /** The grant's membership there (a CI key's role is `ci`); null for the installation without one. */
    membership: z.object({ role: z.enum(GRANT_ROLES), live: z.boolean(), sites }).nullable(),
  }),
);

const member = membershipValue.extend({ account: z.string(), email: z.string(), name: z.string().nullable(), disabled: z.boolean(), joinedAt: z.number() });
export const membersSchema = z.array(member);
export const memberSchema = member;

export const memberUpdateInput = z.strictObject({ org, account: accountId, value: membershipValue, expect: membershipValue });
export const memberRemoveInput = z.strictObject({ org, account: accountId, expect: membershipValue });

const invitation = membershipValue.extend({ id: z.string(), email: z.string(), invitedBy: z.string().nullable(), createdAt: z.number(), expiresAt: z.number() });
export const invitationsSchema = z.array(invitation.extend({ expired: z.boolean() }));
export const invitationSentSchema = z.object({ invitation, mailed: z.boolean(), signIn: z.string() });

export const inviteInput = z.strictObject({ org, email: z.string().min(3).max(254), value: membershipValue });
export const invitationInput = z.strictObject({ org, invitation: z.string().regex(/^inv_[0-9a-f]{24}$/) });

export const meSchema = z.object({
  account: z.object({ id: z.string(), email: z.string(), name: z.string().nullable() }).nullable(),
  installation: z.boolean(),
});

const keySchema = z.object({
  id: z.string(),
  name: z.string(),
  client: z.string(),
  /** `extension`: an author browser extension's key (src/http/key-classes.ts). */
  kind: z.enum(['cli', 'extension']),
  createdAt: z.number(),
  lastUsedAt: z.number(),
  expiresAt: z.number(),
});
export const keysSchema = z.array(keySchema);
/** A CLI key of the account (`key_…`) or a CI key (`ci_…`) of an organisation the grant administers. */
export const keyInput = z.strictObject({ key: z.string().regex(/^(?:key|ci)_[0-9a-f]{16}$/) });

const label = z.string().min(1).max(64).regex(/^[\x20-\x7e]+$/, 'printable ASCII');
/** How long a new CI key works when its maker names no time: a leaked key stops within a year. */
export const CI_KEY_DEFAULT_DAYS = 365;
/** The longest a CI key may work; a pipeline rotates its key at least this often. */
export const CI_KEY_MAX_DAYS = 730;
export const ciKeyCreateInput = z.strictObject({
  /** Default: the only organisation the grant administers (the installation: the default one). */
  org: org.optional(),
  sites: z.array(z.string().min(1).max(64)).min(1).max(50),
  label,
  /** Days until the key stops working; default CI_KEY_DEFAULT_DAYS. */
  expiresInDays: z.number().int().min(1).max(CI_KEY_MAX_DAYS).optional(),
});
export const ciKeySchema = z.object({
  id: z.string(),
  org: z.string(),
  sites: z.array(z.string()),
  label: z.string(),
  createdAt: z.number(),
  createdBy: z.string(),
  lastUsedAt: z.number().nullable(),
  /** Null: made before keys had an expiry; it works until revoked and should be rotated. */
  expiresAt: z.number().nullable(),
});
export const ciKeysSchema = z.array(ciKeySchema);
/** `key` appears in this answer only. */
export const ciKeyCreatedSchema = z.object({ key: z.string(), ciKey: ciKeySchema });
export const revokedSchema = z.object({ revoked: z.number().int() });
