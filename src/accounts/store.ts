// Our accounts: who a person is to Foliwake, whatever signed them in. Accounts,
// links to an authentication provider's subject, organisations, memberships
// with roles, site narrowing and the audit of changes. SQLite now; Neon with the
// rest of the state later.
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { Role } from '../core/permissions.js';
import { rollBack, rollBackTo } from '../shared/sqlite-transaction.js';
import { useWal } from '../shared/sqlite-wal.js';

/** Also applied by the site store (src/sites/store/sqlite.ts): sites live in this file, `sites.org` references `organizations`. */
export const ACCOUNTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT,
  installation_admin INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  disabled_at INTEGER
);
CREATE TABLE IF NOT EXISTS account_identities (
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  linked_at INTEGER NOT NULL,
  PRIMARY KEY (provider, subject)
);
CREATE TABLE IF NOT EXISTS organizations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS memberships (
  org TEXT NOT NULL REFERENCES organizations(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  role TEXT NOT NULL CHECK (role IN ('admin', 'developer', 'author')),
  live INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (org, account_id)
);
CREATE TABLE IF NOT EXISTS membership_sites (
  org TEXT NOT NULL,
  account_id TEXT NOT NULL,
  site TEXT NOT NULL,
  PRIMARY KEY (org, account_id, site),
  FOREIGN KEY (org, account_id) REFERENCES memberships(org, account_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS invitations (
  id TEXT PRIMARY KEY,
  org TEXT NOT NULL REFERENCES organizations(id),
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'developer', 'author')),
  live INTEGER NOT NULL DEFAULT 0,
  sites TEXT,
  invited_by TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  accepted_at INTEGER,
  accepted_by TEXT,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS invitations_email ON invitations (email);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  account_id TEXT,
  action TEXT NOT NULL,
  org TEXT,
  details TEXT NOT NULL
);`;

export interface Account {
  id: string;
  email: string;
  name: string | null;
  installationAdmin: boolean;
  disabled: boolean;
}

export interface Invitation {
  id: string;
  org: string;
  email: string;
  role: Role;
  live: boolean;
  sites: string[] | null;
  expiresAt: number;
}

export interface MembershipRow {
  org: string;
  role: Role;
  live: boolean;
  sites: string[] | null;
}

type Row = Record<string, string | number | null>;

export const normaliseEmail = (email: string): string => email.trim().toLowerCase();

const accountOf = (row: Row): Account => ({
  id: String(row.id),
  email: String(row.email),
  name: row.name == null ? null : String(row.name),
  installationAdmin: Number(row.installation_admin) === 1,
  disabled: row.disabled_at != null,
});

const invitationOf = (row: Row): Invitation => ({ id: String(row.id), org: String(row.org), email: String(row.email), role: row.role as Role, live: Number(row.live) === 1, sites: row.sites == null ? null : (JSON.parse(String(row.sites)) as string[]), expiresAt: Number(row.expires_at) });

export class AccountStore {
  readonly #db: DatabaseSync;

  constructor(file: string, private readonly now: () => number = Date.now) {
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(file);
    useWal(this.#db, () => this.#db.exec(`PRAGMA foreign_keys = ON; ${ACCOUNTS_SCHEMA}`));
  }

  close(): void {
    this.#db.close();
  }

  #depth = 0;

  /**
   * Several writes that stand or fall together. An inner one is a savepoint of the outer: if it
   * fails, its own writes are undone even when the outer catches the failure and goes on.
   */
  transaction<T>(work: () => T): T {
    const outer = this.#depth === 0;
    const savepoint = `sp${this.#depth}`;
    // Begun before the depth counts it: a BEGIN that fails (busy) leaves the store as it was.
    this.#db.exec(outer ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepoint}`);
    this.#depth += 1;
    try {
      const result = work();
      this.#db.exec(outer ? 'COMMIT' : `RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      if (outer) rollBack(this.#db);
      else rollBackTo(this.#db, savepoint);
      throw error;
    } finally {
      this.#depth -= 1;
    }
  }

  accountCount(): number {
    return Number((this.#db.prepare('SELECT count(*) AS n FROM accounts').get() as Row).n);
  }

  createAccount({ email, name = null, installationAdmin = false }: { email: string; name?: string | null; installationAdmin?: boolean }): Account {
    const id = `acc_${randomBytes(12).toString('hex')}`;
    this.#db.prepare('INSERT INTO accounts (id, email, name, installation_admin, created_at) VALUES (?, ?, ?, ?, ?)').run(id, normaliseEmail(email), name, installationAdmin ? 1 : 0, this.now());
    return { id, email: normaliseEmail(email), name, installationAdmin, disabled: false };
  }

  accountById(id: string): Account | null {
    const row = this.#db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as Row | undefined;
    return row ? accountOf(row) : null;
  }

  accountByEmail(email: string): Account | null {
    const row = this.#db.prepare('SELECT * FROM accounts WHERE email = ?').get(normaliseEmail(email)) as Row | undefined;
    return row ? accountOf(row) : null;
  }

  accountByIdentity(provider: string, subject: string): Account | null {
    const row = this.#db.prepare('SELECT a.* FROM accounts a JOIN account_identities i ON i.account_id = a.id WHERE i.provider = ? AND i.subject = ?').get(provider, subject) as Row | undefined;
    return row ? accountOf(row) : null;
  }

  linkIdentity(accountId: string, provider: string, subject: string): void {
    this.#db.prepare('INSERT INTO account_identities (provider, subject, account_id, linked_at) VALUES (?, ?, ?, ?)').run(provider, subject, accountId, this.now());
  }

  ensureOrganization(id: string, name: string): void {
    this.#db.prepare('INSERT OR IGNORE INTO organizations (id, name, created_at) VALUES (?, ?, ?)').run(id, name, this.now());
  }

  /**
   * Adds or replaces the membership, all at once. `sites` null means every site of the organisation;
   * a list narrows it and must name at least one site (an empty list would read back as "all").
   */
  setMembership(org: string, accountId: string, { role, live = false, sites = null }: { role: Role; live?: boolean; sites?: string[] | null }): void {
    const narrowed = sites === null ? null : [...new Set(sites)];
    if (narrowed !== null && (narrowed.length === 0 || narrowed.some((site) => typeof site !== 'string' || site === ''))) {
      throw new TypeError('A membership narrowed to sites must name at least one site; use null for every site of the organisation.');
    }
    this.transaction(() => {
      this.#db.prepare('INSERT INTO memberships (org, account_id, role, live, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (org, account_id) DO UPDATE SET role = excluded.role, live = excluded.live').run(org, accountId, role, live ? 1 : 0, this.now());
      this.#db.prepare('DELETE FROM membership_sites WHERE org = ? AND account_id = ?').run(org, accountId);
      for (const site of narrowed ?? []) this.#db.prepare('INSERT INTO membership_sites (org, account_id, site) VALUES (?, ?, ?)').run(org, accountId, site);
    });
  }

  disableAccount(accountId: string): void {
    this.#db.prepare('UPDATE accounts SET disabled_at = ? WHERE id = ? AND disabled_at IS NULL').run(this.now(), accountId);
  }

  removeMembership(org: string, accountId: string): void {
    this.#db.prepare('DELETE FROM memberships WHERE org = ? AND account_id = ?').run(org, accountId);
  }

  memberships(accountId: string): MembershipRow[] {
    const rows = this.#db.prepare('SELECT org, role, live FROM memberships WHERE account_id = ? ORDER BY org').all(accountId) as Row[];
    return rows.map((row) => {
      const sites = (this.#db.prepare('SELECT site FROM membership_sites WHERE org = ? AND account_id = ? ORDER BY site').all(row.org, accountId) as Row[]).map((s) => String(s.site));
      return { org: String(row.org), role: row.role as Role, live: Number(row.live) === 1, sites: sites.length ? sites : null };
    });
  }

  organizations(): { id: string; name: string }[] {
    return (this.#db.prepare('SELECT id, name FROM organizations ORDER BY id').all() as Row[]).map((row) => ({ id: String(row.id), name: String(row.name) }));
  }

  /** The members of an organisation with their accounts, by e-mail. */
  members(org: string): (MembershipRow & { account: Account; joinedAt: number })[] {
    const rows = this.#db.prepare('SELECT a.*, m.role, m.live, m.created_at AS joined_at FROM memberships m JOIN accounts a ON a.id = m.account_id WHERE m.org = ? ORDER BY a.email').all(org) as Row[];
    return rows.map((row) => {
      const sites = (this.#db.prepare('SELECT site FROM membership_sites WHERE org = ? AND account_id = ? ORDER BY site').all(org, row.id) as Row[]).map((s) => String(s.site));
      return { org, role: row.role as Role, live: Number(row.live) === 1, sites: sites.length ? sites : null, account: accountOf(row), joinedAt: Number(row.joined_at) };
    });
  }

  /** Invitations of an organisation not accepted or revoked, expiring after `since`, oldest first. */
  openInvitations(org: string, since: number): (Invitation & { invitedBy: string | null; createdAt: number })[] {
    const rows = this.#db.prepare('SELECT * FROM invitations WHERE org = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at >= ? ORDER BY created_at').all(org, since) as Row[];
    return rows.map((row) => ({ ...invitationOf(row), invitedBy: row.invited_by == null ? null : String(row.invited_by), createdAt: Number(row.created_at) }));
  }

  createInvitation(invitation: Omit<Invitation, 'id'> & { invitedBy: string | null }): Invitation {
    const id = `inv_${randomBytes(12).toString('hex')}`;
    const email = normaliseEmail(invitation.email);
    this.#db
      .prepare('INSERT INTO invitations (id, org, email, role, live, sites, invited_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, invitation.org, email, invitation.role, invitation.live ? 1 : 0, invitation.sites === null ? null : JSON.stringify(invitation.sites), invitation.invitedBy, this.now(), invitation.expiresAt);
    return { id, org: invitation.org, email, role: invitation.role, live: invitation.live, sites: invitation.sites, expiresAt: invitation.expiresAt };
  }

  /** How many invitations (resends included) one inviter made in an organisation since `since`. */
  invitationsBy(org: string, invitedBy: string | null, since: number): number {
    return Number((this.#db.prepare('SELECT COUNT(*) AS n FROM invitations WHERE org = ? AND invited_by IS ? AND created_at >= ?').get(org, invitedBy, since) as Row).n);
  }

  /** How many invitations, of any organisation, went to this address since `since`. */
  invitationsTo(email: string, since: number): number {
    return Number((this.#db.prepare('SELECT COUNT(*) AS n FROM invitations WHERE email = ? AND created_at >= ?').get(normaliseEmail(email), since) as Row).n);
  }

  /** Invitations of this address that can still be accepted, oldest first. */
  pendingInvitations(email: string): Invitation[] {
    const rows = this.#db.prepare('SELECT * FROM invitations WHERE email = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at >= ? ORDER BY created_at').all(normaliseEmail(email), this.now()) as Row[];
    return rows.map(invitationOf);
  }

  /** Marks it accepted; false when it was not pending any more (another sign-in took it). */
  markInvitationAccepted(id: string, accountId: string): boolean {
    return Number(this.#db.prepare('UPDATE invitations SET accepted_at = ?, accepted_by = ? WHERE id = ? AND accepted_at IS NULL AND revoked_at IS NULL').run(this.now(), accountId, id).changes) === 1;
  }

  revokeInvitation(id: string): boolean {
    return Number(this.#db.prepare('UPDATE invitations SET revoked_at = ? WHERE id = ? AND accepted_at IS NULL AND revoked_at IS NULL').run(this.now(), id).changes) === 1;
  }

  isMember(org: string, accountId: string): boolean {
    return this.#db.prepare('SELECT 1 FROM memberships WHERE org = ? AND account_id = ?').get(org, accountId) !== undefined;
  }

  organizationExists(id: string): boolean {
    return this.#db.prepare('SELECT 1 FROM organizations WHERE id = ?').get(id) !== undefined;
  }

  audit(entry: { accountId: string | null; action: string; org?: string | null; details?: Record<string, unknown> }): void {
    this.#db.prepare('INSERT INTO audit (at, account_id, action, org, details) VALUES (?, ?, ?, ?, ?)').run(this.now(), entry.accountId, entry.action, entry.org ?? null, JSON.stringify(entry.details ?? {}));
  }

  auditLog(): { accountId: string | null; action: string; org: string | null; details: Record<string, unknown> }[] {
    return (this.#db.prepare('SELECT * FROM audit ORDER BY id').all() as Row[]).map((row) => ({ accountId: row.account_id == null ? null : String(row.account_id), action: String(row.action), org: row.org == null ? null : String(row.org), details: JSON.parse(String(row.details)) as Record<string, unknown> }));
  }
}
