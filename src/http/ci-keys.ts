// CI keys: keys that belong to no person, made by an organisation's admin for a pipeline that releases
// code (docs: website/guide/docker-installation.md, "Release code from CI"). A key names its organisation
// and the sites it may act on; its grant is the `ci` role there (src/core/permissions.ts): read, prepare
// and release code, update branch previews; never content, never people. Only a hash of the key is
// kept; the key itself is shown once, when it is made. It works until it expires or is revoked, so a
// leaked key stops by itself; a key made before keys had an expiry has none and works until revoked.
// Kept in our accounts database beside the CLI keys (./auth-store.ts); who made or revoked one goes to
// the audit.
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import type { Grant } from '../core/grants.js';
import { hashOf } from './auth-store.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ci_keys (
  id TEXT PRIMARY KEY,
  org TEXT NOT NULL,
  sites TEXT NOT NULL,
  label TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER,
  expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS ci_keys_org ON ci_keys (org);`;

/** Recognisable in logs and secret scanners; a CLI key starts `fwk_`. */
export const CI_KEY_PREFIX = 'fwci_';
/** How often a key's last use is written. */
const TOUCH_EVERY_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface CiKey {
  id: string;
  org: string;
  sites: string[];
  label: string;
  createdAt: number;
  createdBy: string;
  lastUsedAt: number | null;
  revokedAt: number | null;
  /** When it stops working; null for a key made before keys had an expiry. */
  expiresAt: number | null;
}

type Row = Record<string, string | number | null>;

const keyOf = (row: Row): CiKey => ({
  id: String(row.id),
  org: String(row.org),
  sites: JSON.parse(String(row.sites)) as string[],
  label: String(row.label),
  createdAt: Number(row.created_at),
  createdBy: String(row.created_by),
  lastUsedAt: row.last_used_at == null ? null : Number(row.last_used_at),
  revokedAt: row.revoked_at == null ? null : Number(row.revoked_at),
  expiresAt: row.expires_at == null ? null : Number(row.expires_at),
});

const isExpired = (key: CiKey, now: number): boolean => key.expiresAt !== null && now >= key.expiresAt;

/** What a CI key may do: the `ci` role in its organisation, on its sites only. */
export function ciGrantOf(key: Pick<CiKey, 'id' | 'org' | 'sites'>): Grant {
  const membership = { org: key.org, role: 'ci' as const, live: false, sites: key.sites };
  return { principal: `ci:${key.id}`, installation: false, memberships: [membership] };
}

export class CiKeyStore {
  readonly #db: DatabaseSync;

  /** `file`: our accounts database. */
  constructor(file: string) {
    this.#db = new DatabaseSync(file);
    this.#db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
    this.#db.exec(SCHEMA);
    this.#addExpiryColumn();
  }

  /** A database made before keys expired gets the column; its keys have no expiry and keep working. */
  #addExpiryColumn(): void {
    const columns = this.#db.prepare('PRAGMA table_info(ci_keys)').all() as Row[];
    if (columns.some((column) => column.name === 'expires_at')) return;
    this.#db.exec('ALTER TABLE ci_keys ADD COLUMN expires_at INTEGER');
  }

  close(): void {
    this.#db.close();
  }

  /** A new key that works for `expiresInDays`; `key` is its only appearance. */
  create(input: { org: string; sites: string[]; label: string; by: string; now: number; expiresInDays: number }): {
    key: string;
    record: CiKey;
  } {
    const id = `ci_${randomBytes(8).toString('hex')}`;
    const key = `${CI_KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
    const sites = JSON.stringify([...new Set(input.sites)].sort());
    const expiresAt = input.now + input.expiresInDays * DAY_MS;
    const insert =
      'INSERT INTO ci_keys (id, org, sites, label, token_hash, created_at, created_by, expires_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?)';
    this.#db.prepare(insert).run(id, input.org, sites, input.label, hashOf(key), input.now, input.by, expiresAt);
    return { key, record: this.byId(id) as CiKey };
  }

  byId(id: string): CiKey | null {
    const row = this.#db.prepare('SELECT * FROM ci_keys WHERE id = ?').get(id) as Row | undefined;
    return row ? keyOf(row) : null;
  }

  #byKey(key: string): CiKey | null {
    if (!key.startsWith(CI_KEY_PREFIX)) return null;
    const row = this.#db.prepare('SELECT * FROM ci_keys WHERE token_hash = ?').get(hashOf(key)) as Row | undefined;
    return row ? keyOf(row) : null;
  }

  /** The key that may act now (known, not revoked, not expired), its use recorded; null otherwise. */
  usable(key: string, now: number): CiKey | null {
    const record = this.#byKey(key);
    if (!record || record.revokedAt !== null || isExpired(record, now)) return null;
    if (record.lastUsedAt === null || now - record.lastUsedAt >= TOUCH_EVERY_MS) {
      this.#db.prepare('UPDATE ci_keys SET last_used_at = ? WHERE id = ?').run(now, record.id);
    }
    return record;
  }

  /** Whether this is a key that is not revoked but past its expiry: its pipeline needs a new one. */
  expired(key: string, now: number): boolean {
    const record = this.#byKey(key);
    return record !== null && record.revokedAt === null && isExpired(record, now);
  }

  /** The keys of these organisations that are not revoked (expired ones too, until revoked), oldest first. */
  activeOf(orgs: readonly string[]): CiKey[] {
    const rows = this.#db.prepare('SELECT * FROM ci_keys WHERE revoked_at IS NULL ORDER BY created_at').all() as Row[];
    return rows.map(keyOf).filter((key) => orgs.includes(key.org));
  }

  /** True when it was active and is revoked now. */
  revoke(id: string, now: number): boolean {
    const update = 'UPDATE ci_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL';
    const result = this.#db.prepare(update).run(now, id);
    return Number(result.changes) === 1;
  }
}
