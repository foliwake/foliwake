// Core's `people` port over our accounts database:
// members and invitations of organisations, and an account's CLI keys. Core has
// checked the permission before any of these runs; the rules that belong to the
// data (the last full admin, `expect`, one pending invitation per address) are
// kept here, inside one transaction each.
import type { MailSender } from '../auth/mail.js';
import {
  type Actor,
  type CiKeyView,
  type CliKeyView,
  type InvitationSent,
  type Member,
  type MembershipValue,
  type People,
  PeopleError,
} from '../core/people/port.js';
import { AuthStore } from '../http/auth-store.js';
import { type CiKey, CiKeyStore } from '../http/ci-keys.js';
import { DEFAULT_DEVICE_FLOW } from '../http/device-flow.js';
import { type KeyClass, keyClassOf } from '../http/key-classes.js';
import { type Accounts, AccountsError } from './accounts.js';
import type { Invitation } from './store.js';

/** How long an expired invitation is still listed (to resend it). */
const EXPIRED_SHOWN_MS = 30 * 24 * 60 * 60 * 1000;

export interface PeopleOptions {
  accounts: Accounts;
  /** Our accounts database, where the CLI keys are too. */
  accountsFile: string;
  /** The server's mail; null: none (the answer carries the address to pass on). */
  mail: MailSender | null;
  /** Where an invited person signs in (absolute). */
  signIn: string;
  now?: () => number;
  /** Invitation mail (resends included) per window: per inviter in an organisation, and per address. */
  limits?: { perInviter?: number; perAddress?: number; windowMs?: number };
}

/**
 * Counted from the invitations table itself, inside the transaction that adds one: every
 * process on this database shares them, and the count and the new row cannot interleave.
 */
export const INVITATION_LIMITS = { perInviter: 30, perAddress: 3, windowMs: 60 * 60 * 1000 };

const accountIdOf = (actor: Actor): string | null => (actor.startsWith('account:') ? actor.slice('account:'.length) : null);
const sameSites = (a: string[] | null, b: string[] | null) => (a === null || b === null ? a === b : [...new Set(a)].sort().join('\0') === [...new Set(b)].sort().join('\0'));
const same = (a: MembershipValue, b: MembershipValue) => a.role === b.role && a.live === b.live && sameSites(a.sites, b.sites);
/** A developer's live flag; the other roles have none. */
const normal = (value: MembershipValue): MembershipValue => ({ role: value.role, live: value.role === 'developer' && value.live, sites: value.sites === null ? null : [...new Set(value.sites)].sort() });
const isFullAdmin = (member: Pick<Member, 'role' | 'sites' | 'disabled'>) => member.role === 'admin' && member.sites === null && !member.disabled;

const ACCOUNTS_CODES = { NO_ORGANIZATION: 'There is no such organisation.', ALREADY_MEMBER: 'This person is already a member of the organisation; change their role instead.', INVALID_EMAIL: 'This is not an e-mail address.' } as const;

/** One transaction: the organisation, its first admin, the audit line. */
function createOrganization(
  store: Accounts['store'],
  audit: Audit,
  input: { id: string; name: string; admin: string | null },
  actor: Actor,
): { id: string; name: string } {
  return store.transaction(() => {
    if (store.organizationExists(input.id)) {
      throw new PeopleError('ORGANIZATION_EXISTS', 'An organisation with this id exists already.');
    }
    store.ensureOrganization(input.id, input.name);
    if (input.admin !== null) store.setMembership(input.id, input.admin, { role: 'admin' });
    audit(actor, 'org.create', input.id, { name: input.name, admin: input.admin });
    return { id: input.id, name: input.name };
  });
}

type StoredKey = { id: string; name: string; client: string; createdAt: number; lastUsedAt: number };

/** How long a key lives after its last use: its class's idle time, shorter for installation authority. */
function idleMsOf(kind: KeyClass, installation: boolean): number {
  if (kind === 'extension') return DEFAULT_DEVICE_FLOW.extensionIdleMs;
  return installation ? DEFAULT_DEVICE_FLOW.installationIdleMs : DEFAULT_DEVICE_FLOW.tokenIdleMs;
}

/** A signed-in computer or browser as people see it: it expires after its idle time (key-classes.ts). */
function keyView(key: StoredKey, installation: boolean): CliKeyView {
  const kind = keyClassOf(key.client);
  const { id, name, client, createdAt, lastUsedAt } = key;
  return { id, name, client, kind, createdAt, lastUsedAt, expiresAt: lastUsedAt + idleMsOf(kind, installation) };
}

/** A key that is not revoked and not past its idle limit at `at`. */
const isLiveKey = (key: { revokedAt: number | null } & StoredKey, installation: boolean, at: number): boolean =>
  key.revokedAt === null && at <= keyView(key, installation).expiresAt;

/** The account's keys that may still act at `at`, as people see them. */
function liveKeyViews(keys: AuthStore, accounts: Accounts, accountId: string, at: number): CliKeyView[] {
  const installation = accounts.store.accountById(accountId)?.installationAdmin === true;
  const live = keys.keysOf(accountId).filter((key) => isLiveKey(key, installation, at));
  return live.map((key) => keyView(key, installation));
}

/** The keys of people and of CI, on connections of their own; both or none. */
export function openKeyStores(accountsFile: string): { keys: AuthStore; ciKeys: CiKeyStore } {
  const keys = new AuthStore(accountsFile);
  try {
    return { keys, ciKeys: new CiKeyStore(accountsFile) };
  } catch (error) {
    keys.close();
    throw error;
  }
}

export function openPeople({ accounts, accountsFile, mail, signIn, now = Date.now, limits: limitOptions }: PeopleOptions): People & { close(): void } {
  const { store } = accounts;
  const { keys, ciKeys } = openKeyStores(accountsFile);
  const limits = { ...INVITATION_LIMITS, ...limitOptions };
  const audit = (actor: Actor, action: string, org: string | null, details: Record<string, unknown>) =>
    store.audit({ accountId: accountIdOf(actor), action, org, details: accountIdOf(actor) ? details : { ...details, by: actor } });

  function members(org: string): Member[] {
    if (!store.organizationExists(org)) throw new PeopleError('NO_ORGANIZATION', 'There is no such organisation.');
    return store.members(org).map(({ account, role, live, sites, joinedAt }) => ({ account: account.id, email: account.email, name: account.name, disabled: account.disabled, role, live, sites, joinedAt }));
  }

  /** The member as it is now, when it is still as the caller read it. */
  function current(org: string, accountId: string, expect: MembershipValue): { member: Member; all: Member[] } {
    const all = members(org);
    const member = all.find((m) => m.account === accountId);
    if (!member) throw new PeopleError('MEMBER_UNKNOWN', 'This account is not a member of the organisation.');
    if (!same(member, normal(expect))) throw new PeopleError('MEMBERSHIP_CHANGED', 'This membership was changed since it was read; reload it.');
    return { member, all };
  }

  function keepAnAdmin(all: Member[], member: Member, next: MembershipValue | null): void {
    if (!isFullAdmin(member) || (next && isFullAdmin({ ...next, disabled: member.disabled }))) return;
    if (all.filter(isFullAdmin).length <= 1) throw new PeopleError('LAST_ADMIN', 'The organisation needs at least one admin over all its sites; make someone else admin first.');
  }

  function invitationView(invitation: Invitation & { invitedBy: string | null; createdAt: number }) {
    const by = invitation.invitedBy === null ? null : store.accountById(invitation.invitedBy);
    return { id: invitation.id, email: invitation.email, role: invitation.role, live: invitation.live, sites: invitation.sites, invitedBy: by?.email ?? null, createdAt: invitation.createdAt, expiresAt: invitation.expiresAt };
  }

  function openInvitation(org: string, id: string) {
    const found = store.openInvitations(org, 0).find((invitation) => invitation.id === id);
    if (!found) throw new PeopleError('INVITATION_UNKNOWN', 'There is no such open invitation in this organisation.');
    return found;
  }

  /**
   * One transaction (BEGIN IMMEDIATE, or a savepoint of the caller's): the open-invitation check,
   * the limits and the insert, so two processes on this database cannot both pass the check.
   */
  function invite(org: string, email: string, value: MembershipValue, actor: Actor) {
    const { role, live, sites } = normal(value);
    const invitedBy = accountIdOf(actor);
    try {
      return store.transaction(() => {
        if (store.pendingInvitations(email).some((invitation) => invitation.org === org)) throw new PeopleError('ALREADY_INVITED', 'This address has an open invitation to the organisation; resend it instead.');
        const since = now() - limits.windowMs;
        if (store.invitationsBy(org, invitedBy, since) >= limits.perInviter || store.invitationsTo(email, since) >= limits.perAddress) {
          throw new PeopleError('INVITATIONS_LIMITED', 'Too many invitations were sent lately (by you, or to this address); try again later.');
        }
        return accounts.invite({ org, email, role, live, sites, invitedBy });
      });
    } catch (error) {
      if (error instanceof AccountsError && error.code in ACCOUNTS_CODES) throw new PeopleError(error.code as keyof typeof ACCOUNTS_CODES, ACCOUNTS_CODES[error.code as keyof typeof ACCOUNTS_CODES]);
      throw error;
    }
  }

  /** The mail, when the server has one; a failure only means the admin passes the address on. */
  async function sent(invitation: Invitation): Promise<InvitationSent> {
    let mailed = mail !== null;
    if (mail) {
      try {
        await mail.send({ to: invitation.email, subject: 'You are invited to Foliwake', text: `You are invited to the organisation "${invitation.org}" on Foliwake as ${invitation.role}.\n\nSign in with this address within 7 days: ${signIn}` });
      } catch {
        mailed = false;
      }
    }
    const created = store.openInvitations(invitation.org, 0).find((each) => each.id === invitation.id);
    return { invitation: created ? invitationView(created) : { ...invitation, invitedBy: null, createdAt: now() }, mailed, signIn };
  }

  const liveKeys = (accountId: string) => liveKeyViews(keys, accounts, accountId, now());

  return {
    organizations: () => store.organizations(),
    createOrganization: ({ id, name, admin }, actor) => createOrganization(store, audit, { id, name, admin }, actor),
    account(accountId) {
      const account = store.accountById(accountId);
      return account ? { id: account.id, email: account.email, name: account.name } : null;
    },
    members,
    updateMember(org, accountId, value, expect, actor) {
      const next = normal(value);
      return store.transaction(() => {
        const { member, all } = current(org, accountId, expect);
        keepAnAdmin(all, member, next);
        store.setMembership(org, accountId, next);
        audit(actor, 'membership.changed', org, { account: accountId, from: { role: member.role, live: member.live, sites: member.sites }, to: next });
        return { ...member, ...next };
      });
    },
    removeMember(org, accountId, expect, actor) {
      store.transaction(() => {
        const { member, all } = current(org, accountId, expect);
        keepAnAdmin(all, member, null);
        store.removeMembership(org, accountId);
        audit(actor, 'membership.removed', org, { account: accountId, role: member.role });
      });
    },
    invitations(org) {
      if (!store.organizationExists(org)) throw new PeopleError('NO_ORGANIZATION', 'There is no such organisation.');
      const at = now();
      return store.openInvitations(org, at - EXPIRED_SHOWN_MS).map((invitation) => ({ ...invitationView(invitation), expired: invitation.expiresAt < at }));
    },
    invite: async (org, email, value, actor) => sent(invite(org, email, value, actor)),
    revokeInvitation(org, id, actor) {
      store.transaction(() => {
        openInvitation(org, id);
        store.revokeInvitation(id);
        audit(actor, 'invitation.revoked', org, { invitation: id });
      });
    },
    async resendInvitation(org, id, actor) {
      const again = store.transaction(() => {
        const old = openInvitation(org, id);
        store.revokeInvitation(id);
        const invitation = invite(org, old.email, old, actor);
        audit(actor, 'invitation.resent', org, { invitation: invitation.id, replaces: id });
        return invitation;
      });
      return sent(again);
    },
    keys: liveKeys,
    revokeKey(accountId, keyId) {
      if (!liveKeys(accountId).some((key) => key.id === keyId)) throw new PeopleError('KEY_UNKNOWN', 'This account has no such signed-in computer.');
      keys.revoke(keyId, now());
      store.audit({ accountId, action: 'cli_key.revoked', details: { key: keyId } });
    },
    revokeAllKeys(accountId) {
      const all = keys.keysOf(accountId).filter((key) => key.revokedAt === null);
      for (const key of all) keys.revoke(key.id, now());
      if (all.length) store.audit({ accountId, action: 'cli_key.revoked_all', details: { count: all.length } });
      return all.length;
    },
    ...ciKeyMethods(ciKeys, audit, now),
    audit: ({ action, org, details }, actor) => audit(actor, action, org, details),
    close: () => {
      keys.close();
      ciKeys.close();
    },
  };
}

const ciKeyView = ({ id, org, sites, label, createdAt, createdBy, lastUsedAt, expiresAt }: CiKey): CiKeyView =>
  ({ id, org, sites, label, createdAt, createdBy, lastUsedAt, expiresAt });

type Audit = (actor: Actor, action: string, org: string | null, details: Record<string, unknown>) => void;

/** CI keys (src/http/ci-keys.ts): made and revoked with an audit entry each; core checked the permission. */
function ciKeyMethods(store: CiKeyStore, audit: Audit, now: () => number) {
  return {
    createCiKey(input: { org: string; sites: string[]; label: string; expiresInDays: number }, actor: Actor) {
      const { key, record } = store.create({ ...input, by: actor, now: now() });
      const details = { key: record.id, sites: record.sites, label: record.label, expiresAt: record.expiresAt };
      audit(actor, 'ci_key.created', input.org, details);
      return { key, ciKey: ciKeyView(record) };
    },
    ciKeys: (orgs: readonly string[]) => store.activeOf(orgs).map(ciKeyView),
    ciKeyOrg(id: string) {
      const record = store.byId(id);
      return record && record.revokedAt === null ? record.org : null;
    },
    revokeCiKey(id: string, actor: Actor) {
      const record = store.byId(id);
      if (!record || !store.revoke(id, now())) throw new PeopleError('KEY_UNKNOWN', 'There is no such CI key.');
      audit(actor, 'ci_key.revoked', record.org, { key: id });
    },
  };
}
