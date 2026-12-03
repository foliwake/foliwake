// What the server asks of our accounts: which account an identity is, what
// grant an account holds, and bootstrap of the first admin. The identity comes
// from the authentication adapter; everything decided here is ours.
import type { Grant } from '../core/index.js';
import type { Role } from '../core/permissions.js';
import type { Identity } from '../auth/adapter.js';
import { type Account, AccountStore, type Invitation, normaliseEmail } from './store.js';

/** How long an invitation can be accepted. */
export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** The organisation every existing site belongs to until it names another. */
export const DEFAULT_ORG = 'default';

export class AccountsError extends Error {
  constructor(
    readonly code: 'NO_ACCOUNT' | 'EMAIL_NOT_VERIFIED' | 'ACCOUNT_DISABLED' | 'ALREADY_BOOTSTRAPPED' | 'NO_ORGANIZATION' | 'ALREADY_MEMBER' | 'INVALID_EMAIL',
    message: string,
  ) {
    super(message);
  }
}

export class Accounts {
  constructor(readonly store: AccountStore) {}

  /**
   * The account of a signed-in identity: its link, else the account with that verified e-mail
   * (made by bootstrap or an invitation), else a new account for a verified e-mail with a pending
   * invitation. No open sign-up. Pending invitations of the account's e-mail are accepted here.
   */
  accountFor(identity: Identity): Account {
    const linked = this.store.accountByIdentity(identity.provider, identity.subject);
    const account = linked ?? this.#linkByEmail(identity);
    if (account.disabled) throw new AccountsError('ACCOUNT_DISABLED', 'This account is disabled.');
    // Only for an e-mail the provider verified now: a link alone does not prove today's address.
    if (identity.emailVerified && normaliseEmail(identity.email) === account.email) this.#acceptInvitations(account);
    return account;
  }

  #linkByEmail(identity: Identity): Account {
    if (!identity.emailVerified) throw new AccountsError('EMAIL_NOT_VERIFIED', 'The sign-in did not verify this e-mail address.');
    return this.store.transaction(() => {
      let account = this.store.accountByEmail(identity.email);
      if (!account) {
        if (this.store.pendingInvitations(identity.email).length === 0) throw new AccountsError('NO_ACCOUNT', 'There is no account for this e-mail address; ask an admin of your organisation for an invitation.');
        account = this.store.createAccount({ email: identity.email });
        this.store.audit({ accountId: account.id, action: 'account.created', details: { by: 'invitation' } });
      }
      this.store.linkIdentity(account.id, identity.provider, identity.subject);
      this.store.audit({ accountId: account.id, action: 'identity.linked', details: { provider: identity.provider } });
      return account;
    });
  }

  #acceptInvitations(account: Account): void {
    for (const invitation of this.store.pendingInvitations(account.email)) {
      this.store.transaction(() => {
        if (!this.store.markInvitationAccepted(invitation.id, account.id)) return;
        // An existing membership is not lowered or narrowed by an invitation; a new one is made as invited.
        if (!this.store.isMember(invitation.org, account.id)) this.store.setMembership(invitation.org, account.id, { role: invitation.role, live: invitation.live, sites: invitation.sites });
        this.store.audit({ accountId: account.id, action: 'invitation.accepted', org: invitation.org, details: { invitation: invitation.id, role: invitation.role } });
      });
    }
  }

  /** Invites an e-mail address into an organisation with a role; accepted when that address signs in, within 7 days. */
  invite({ org, email, role, live = false, sites = null, invitedBy }: { org: string; email: string; role: Role; live?: boolean; sites?: string[] | null; invitedBy: string | null }): Invitation {
    const address = normaliseEmail(email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) throw new AccountsError('INVALID_EMAIL', 'This is not an e-mail address.');
    if (sites !== null && (sites.length === 0 || sites.some((site) => !site))) throw new TypeError('An invitation narrowed to sites must name at least one site.');
    return this.store.transaction(() => {
      if (!this.store.organizationExists(org)) throw new AccountsError('NO_ORGANIZATION', 'There is no such organisation.');
      const existing = this.store.accountByEmail(address);
      if (existing && this.store.isMember(org, existing.id)) throw new AccountsError('ALREADY_MEMBER', 'This person is already a member of the organisation; change their role instead.');
      const invitation = this.store.createInvitation({ org, email: address, role, live, sites: sites === null ? null : [...new Set(sites)], expiresAt: Date.now() + INVITATION_TTL_MS, invitedBy });
      this.store.audit({ accountId: invitedBy, action: 'invitation.created', org, details: { invitation: invitation.id, role } });
      return invitation;
    });
  }

  /** Whether a sign-in link may be mailed to this address: an active account, or a pending invitation. */
  mayReceiveLink(email: string): boolean {
    const account = this.store.accountByEmail(email);
    return account ? !account.disabled : this.store.pendingInvitations(email).length > 0;
  }

  /** The grant of an account, read now: a changed role or a removed member counts at once. */
  grantOf(accountId: string): Grant | null {
    const account = this.store.accountById(accountId);
    if (!account || account.disabled) return null;
    return { principal: `account:${account.id}`, installation: account.installationAdmin, memberships: this.store.memberships(account.id) };
  }

  /** The first account: owner and admin of the default organisation. Only while there is none. */
  bootstrap(email: string, { installationAdmin }: { installationAdmin: boolean }): Account {
    return this.store.transaction(() => {
      if (this.store.accountCount() > 0) throw new AccountsError('ALREADY_BOOTSTRAPPED', 'This server already has accounts; invite people instead.');
      const account = this.store.createAccount({ email, installationAdmin });
      this.store.ensureOrganization(DEFAULT_ORG, 'Default');
      this.store.setMembership(DEFAULT_ORG, account.id, { role: 'admin' });
      this.store.audit({ accountId: account.id, action: 'account.bootstrapped', org: DEFAULT_ORG, details: { installationAdmin } });
      return account;
    });
  }
}
