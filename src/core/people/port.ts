// The server's accounts as core asks for them:
// organisations, their members and invitations, and the CLI keys of an account.
// Implemented over our accounts database (src/accounts/people.ts); core checks
// permissions before it calls any of these.
import type { Role } from '../permissions.js';

export interface MembershipValue {
  role: Role;
  live: boolean;
  /** Null: every site of the organisation. */
  sites: string[] | null;
}

export interface Member extends MembershipValue {
  account: string;
  email: string;
  name: string | null;
  disabled: boolean;
  joinedAt: number;
}

export interface PendingInvitation extends MembershipValue {
  id: string;
  email: string;
  invitedBy: string | null;
  createdAt: number;
  expiresAt: number;
}

export interface InvitationSent {
  invitation: PendingInvitation;
  /** Whether the invitation mail went out; when not, a link printed on the server is passed on (`account link`). */
  mailed: boolean;
  signIn: string;
}

export interface CliKeyView {
  id: string;
  /** The computer it was issued to. */
  name: string;
  client: string;
  /** `extension`: an author browser extension's key, shorter-lived and limited to its procedures. */
  kind: 'cli' | 'extension';
  createdAt: number;
  lastUsedAt: number;
  expiresAt: number;
}

/** A CI key as it is listed: never the key itself (src/http/ci-keys.ts). */
export interface CiKeyView {
  id: string;
  org: string;
  sites: string[];
  label: string;
  createdAt: number;
  /** The principal that made it. */
  createdBy: string;
  lastUsedAt: number | null;
  /** When it stops working; null for a key made before keys had an expiry (rotate it). */
  expiresAt: number | null;
}

/** Who acts: the grant's principal (`account:acc_…`, `operator:cli`), written to the audit. */
export type Actor = string;

export class PeopleError extends Error {
  constructor(
    readonly code:
      | 'NO_ORGANIZATION'
      | 'MEMBER_UNKNOWN'
      | 'MEMBERSHIP_CHANGED'
      | 'LAST_ADMIN'
      | 'ALREADY_MEMBER'
      | 'ALREADY_INVITED'
      | 'INVALID_EMAIL'
      | 'INVITATION_UNKNOWN'
      | 'KEY_UNKNOWN'
      | 'INVITATIONS_LIMITED'
      | 'ORGANIZATION_EXISTS',
    message: string,
  ) {
    super(message);
  }
}

export interface People {
  organizations(): { id: string; name: string }[];
  /** A new organisation; `admin` (an account id) becomes its admin over all its sites. Audited. */
  createOrganization(
    input: { id: string; name: string; admin: string | null },
    actor: Actor,
  ): { id: string; name: string };
  account(accountId: string): { id: string; email: string; name: string | null } | null;
  members(org: string): Member[];
  /** Replaces the membership when it is still `expect`; keeps a full admin in the organisation. */
  updateMember(org: string, accountId: string, next: MembershipValue, expect: MembershipValue, actor: Actor): Member;
  removeMember(org: string, accountId: string, expect: MembershipValue, actor: Actor): void;
  /** Pending ones and those expired within the last 30 days. */
  invitations(org: string): (PendingInvitation & { expired: boolean })[];
  invite(org: string, email: string, value: MembershipValue, actor: Actor): Promise<InvitationSent>;
  revokeInvitation(org: string, id: string, actor: Actor): void;
  /** Revokes it and invites the same address again with the same role, for a fresh 7 days. */
  resendInvitation(org: string, id: string, actor: Actor): Promise<InvitationSent>;
  /** The account's CLI keys that still work. */
  keys(accountId: string): CliKeyView[];
  revokeKey(accountId: string, keyId: string): void;
  /** How many were revoked. */
  revokeAllKeys(accountId: string): number;
  /** A new CI key; `key` is shown this once and kept only as a hash. */
  createCiKey(
    input: { org: string; sites: string[]; label: string; expiresInDays: number },
    actor: Actor,
  ): { key: string; ciKey: CiKeyView };
  /** The CI keys of these organisations that still work. */
  ciKeys(orgs: readonly string[]): CiKeyView[];
  /** The organisation of a CI key that still works; null when there is none with this ID. */
  ciKeyOrg(id: string): string | null;
  revokeCiKey(id: string, actor: Actor): void;
  /** Writes one line to the audit (who, when, what, of which organisation); `details` hold no secret. */
  audit(entry: { action: string; org: string; details: Record<string, unknown> }, actor: Actor): void;
}
