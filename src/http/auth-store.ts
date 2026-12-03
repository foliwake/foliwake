// Device sign-ins and the CLI keys they become, in our accounts database. A key belongs to an account and names
// the computer it was issued to; what it may do is the account's grant, read
// on every request. Only hashes of device codes and keys are kept.
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS device_requests (
  device_hash TEXT PRIMARY KEY,
  user_code TEXT NOT NULL UNIQUE,
  client TEXT NOT NULL,
  host TEXT NOT NULL,
  client_address TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  interval_s INTEGER NOT NULL,
  last_poll_at INTEGER,
  state TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'denied', 'consumed')),
  account_id TEXT
);
CREATE TABLE IF NOT EXISTS cli_keys (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  name TEXT NOT NULL,
  client TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS cli_keys_account ON cli_keys (account_id);`;

/** RFC 8628 §6.1: no vowels, so a code spells no word; 20^8 is about 34 bits. */
const USER_CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';
const TOKEN_PREFIX = 'fwk_';
/** How often a key's last use is written: reads do not each cost a write. */
const TOUCH_EVERY_MS = 60 * 60 * 1000;

export const hashOf = (secret: string): string => createHash('sha256').update(secret).digest('hex');

export interface DeviceRequest {
  userCode: string;
  client: string;
  host: string;
  /** The address the sign-in was started from, as this server saw it; null for a request stored without one. */
  clientAddress: string | null;
  createdAt: number;
  expiresAt: number;
  intervalS: number;
  lastPollAt: number | null;
  state: 'pending' | 'approved' | 'denied' | 'consumed';
  accountId: string | null;
}

export interface CliKey {
  id: string;
  accountId: string;
  /** The computer it was issued to. */
  name: string;
  client: string;
  createdAt: number;
  lastUsedAt: number;
  revokedAt: number | null;
}

type Row = Record<string, string | number | null>;

/** `XXXXXXXX` as typed (dashes, spaces, case ignored), or null when it cannot be a code. */
export function normaliseUserCode(typed: string): string | null {
  const code = typed.toUpperCase().replace(/[\s-]/g, '');
  return code.length === 8 && [...code].every((c) => USER_CODE_ALPHABET.includes(c)) ? code : null;
}

export const displayUserCode = (code: string): string => `${code.slice(0, 4)}-${code.slice(4)}`;

const deviceOf = (row: Row): DeviceRequest => ({
  userCode: String(row.user_code),
  client: String(row.client),
  host: String(row.host),
  clientAddress: row.client_address == null ? null : String(row.client_address),
  createdAt: Number(row.created_at),
  expiresAt: Number(row.expires_at),
  intervalS: Number(row.interval_s),
  lastPollAt: row.last_poll_at == null ? null : Number(row.last_poll_at),
  state: row.state as DeviceRequest['state'],
  accountId: row.account_id == null ? null : String(row.account_id),
});

const keyOf = (row: Row): CliKey => ({ id: String(row.id), accountId: String(row.account_id), name: String(row.name), client: String(row.client), createdAt: Number(row.created_at), lastUsedAt: Number(row.last_used_at), revokedAt: row.revoked_at == null ? null : Number(row.revoked_at) });

export class AuthStore {
  readonly #db: DatabaseSync;

  /** `file`: our accounts database, made private by the server's auth set-up. */
  constructor(file: string) {
    this.#db = new DatabaseSync(file);
    this.#db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
    this.#db.exec(SCHEMA);
    this.#addClientAddressColumn();
  }

  /** A database made before requests kept their start address gets the column; its old rows show none. */
  #addClientAddressColumn(): void {
    const columns = this.#db.prepare('PRAGMA table_info(device_requests)').all() as Row[];
    if (columns.some((column) => column.name === 'client_address')) return;
    this.#db.exec('ALTER TABLE device_requests ADD COLUMN client_address TEXT');
  }

  close(): void {
    this.#db.close();
  }

  createDeviceRequest({
    client,
    host,
    address = null,
    now,
    ttlMs,
    intervalS,
  }: {
    client: string;
    host: string;
    address?: string | null;
    now: number;
    ttlMs: number;
    intervalS: number;
  }): { deviceCode: string; userCode: string } {
    const deviceCode = randomBytes(32).toString('base64url');
    // A collision with a live code is retried; one that expired is removed first.
    this.#db.prepare('DELETE FROM device_requests WHERE expires_at < ?').run(now);
    for (;;) {
      const userCode = Array.from({ length: 8 }, () => USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)]).join('');
      try {
        this.#db
          .prepare(
            'INSERT INTO device_requests (device_hash, user_code, client, host, client_address, created_at, ' +
              "expires_at, interval_s, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')",
          )
          .run(hashOf(deviceCode), userCode, client, host, address, now, now + ttlMs, intervalS);
        return { deviceCode, userCode };
      } catch (error) {
        if (!String((error as Error).message).includes('UNIQUE')) throw error;
      }
    }
  }

  pendingCount(now: number): number {
    return Number((this.#db.prepare("SELECT count(*) AS n FROM device_requests WHERE state = 'pending' AND expires_at >= ?").get(now) as Row).n);
  }

  deviceByCode(deviceCode: string): DeviceRequest | null {
    const row = this.#db.prepare('SELECT * FROM device_requests WHERE device_hash = ?').get(hashOf(deviceCode)) as Row | undefined;
    return row ? deviceOf(row) : null;
  }

  deviceByUserCode(userCode: string): DeviceRequest | null {
    const row = this.#db.prepare('SELECT * FROM device_requests WHERE user_code = ?').get(userCode) as Row | undefined;
    return row ? deviceOf(row) : null;
  }

  recordPoll(deviceCode: string, now: number, intervalS: number): void {
    this.#db.prepare('UPDATE device_requests SET last_poll_at = ?, interval_s = ? WHERE device_hash = ?').run(now, intervalS, hashOf(deviceCode));
  }

  /** Approves (for an account) or denies a pending, unexpired request; false when it is no longer one. */
  decide(userCode: string, now: number, decision: { approve: string } | { deny: true }): boolean {
    const [state, accountId] = 'approve' in decision ? ['approved', decision.approve] : ['denied', null];
    const result = this.#db.prepare("UPDATE device_requests SET state = ?, account_id = ? WHERE user_code = ? AND state = 'pending' AND expires_at >= ?").run(state, accountId, userCode, now);
    return Number(result.changes) === 1;
  }

  /**
   * The key of an approved request, issued once: the request is consumed in the same transaction.
   * `accountActive` is asked inside it, so a key is never issued to an account disabled since approval.
   */
  issueKey(deviceCode: string, now: number, accountActive: (accountId: string) => boolean): { key: string; accountId: string } | { refused: 'expired' | 'account' } {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.#db.prepare("SELECT * FROM device_requests WHERE device_hash = ? AND state = 'approved' AND expires_at >= ?").get(hashOf(deviceCode), now) as Row | undefined;
      const request = row ? deviceOf(row) : null;
      if (!request || request.accountId === null) {
        this.#db.exec('ROLLBACK');
        return { refused: 'expired' };
      }
      this.#db.prepare("UPDATE device_requests SET state = 'consumed' WHERE device_hash = ?").run(hashOf(deviceCode));
      if (!accountActive(request.accountId)) {
        this.#db.exec('COMMIT');
        return { refused: 'account' };
      }
      const key = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
      this.#db
        .prepare('INSERT INTO cli_keys (id, account_id, name, client, token_hash, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(`key_${randomBytes(8).toString('hex')}`, request.accountId, request.host, request.client, hashOf(key), now, now);
      this.#db.exec('COMMIT');
      return { key, accountId: request.accountId };
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  keyByValue(key: string): CliKey | null {
    if (!key.startsWith(TOKEN_PREFIX)) return null;
    const row = this.#db.prepare('SELECT * FROM cli_keys WHERE token_hash = ?').get(hashOf(key)) as Row | undefined;
    return row ? keyOf(row) : null;
  }

  keysOf(accountId: string): CliKey[] {
    return (this.#db.prepare('SELECT * FROM cli_keys WHERE account_id = ? ORDER BY created_at').all(accountId) as Row[]).map(keyOf);
  }

  touch(key: CliKey, now: number): void {
    if (now - key.lastUsedAt >= TOUCH_EVERY_MS) this.#db.prepare('UPDATE cli_keys SET last_used_at = ? WHERE id = ?').run(now, key.id);
  }

  revoke(keyId: string, now: number): void {
    this.#db.prepare('UPDATE cli_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, keyId);
  }
}
