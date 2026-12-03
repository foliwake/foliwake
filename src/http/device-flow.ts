// The device authorization grant (RFC 8628) as this listener runs it, and the
// check of a CLI key on every request. No HTTP here: routes call these. What a
// key may do is never stored with it: it is its account's grant, read now.
import type { Accounts } from '../accounts/accounts.js';
import { type Grant, refusal } from '../core/index.js';
import { type AuthStore, type CliKey, displayUserCode, normaliseUserCode } from './auth-store.js';
import { CI_KEY_PREFIX, type CiKeyStore, ciGrantOf } from './ci-keys.js';
import { INSTALLATION_KEY_IDLE_MS, KEY_IDLE_MS, classMayCall, keyClassOf } from './key-classes.js';

const ciKeyExpired = () =>
  refusal('CI_KEY_EXPIRED', 'unauthorized', 'This CI key has expired. Create a new key and update the CI secret.');

export interface DeviceFlowOptions {
  /** How long a started sign-in can be approved. */
  requestTtlMs: number;
  /** The least seconds between two polls of one request. */
  intervalS: number;
  /** A token expires this long after its last use. */
  tokenIdleMs: number;
  /** A CLI key of an account with installation authority expires this long after its last use. */
  installationIdleMs: number;
  /** An author extension's token (./key-classes.ts) expires this long after its last use. */
  extensionIdleMs: number;
  /** Started sign-ins that may wait at once, over all clients. */
  maxPending: number;
}

export const DEFAULT_DEVICE_FLOW: DeviceFlowOptions = {
  requestTtlMs: 10 * 60 * 1000,
  intervalS: 5,
  tokenIdleMs: KEY_IDLE_MS.cli,
  installationIdleMs: INSTALLATION_KEY_IDLE_MS,
  extensionIdleMs: KEY_IDLE_MS.extension,
  maxPending: 500,
};

/** RFC 8628 §3.5 error codes of the token endpoint. */
export type PollError = 'authorization_pending' | 'slow_down' | 'access_denied' | 'expired_token' | 'invalid_request';

/** `email`: the account's address, so the CLI can show which account a computer is signed in as. */
export type PollResult = { token: string; expiresInS: number; email: string | null } | { error: PollError };

export type StartResult = { deviceCode: string; userCode: string; expiresInS: number; intervalS: number } | { error: 'busy' };

/**
 * A started sign-in as the approval page shows it. `client` and `host` are what the device said about itself;
 * `address` and `startedAt` are what this server saw.
 */
export interface PendingRequest {
  userCode: string;
  client: string;
  host: string;
  address: string | null;
  startedAt: number;
}

const SLOW_DOWN_STEP_S = 5;

/** What a client may say about itself: shown on the approval page, so short and printable. */
export function label(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const clean = value.replace(/[^\x20-\x7e]/g, '').trim().slice(0, 64);
  return clean || fallback;
}

export class DeviceFlow {
  constructor(
    readonly store: AuthStore,
    readonly accounts: Accounts,
    readonly options: DeviceFlowOptions,
    private readonly now: () => number = Date.now,
    private readonly ciKeys: CiKeyStore | null = null,
  ) {}

  /** `address`: where the request came from, as this server sees it (shown on the approval page). */
  start(client: string, host: string, address: string): StartResult {
    const now = this.now();
    if (this.store.pendingCount(now) >= this.options.maxPending) return { error: 'busy' };
    const { requestTtlMs: ttlMs, intervalS } = this.options;
    const { deviceCode, userCode } = this.store.createDeviceRequest({ client, host, address, now, ttlMs, intervalS });
    return { deviceCode, userCode: displayUserCode(userCode), expiresInS: Math.floor(this.options.requestTtlMs / 1000), intervalS: this.options.intervalS };
  }

  poll(deviceCode: unknown): PollResult {
    if (typeof deviceCode !== 'string' || deviceCode.length > 128) return { error: 'invalid_request' };
    const now = this.now();
    const request = this.store.deviceByCode(deviceCode);
    if (!request) return { error: 'invalid_request' };
    if (request.state === 'consumed' || request.expiresAt < now) return { error: 'expired_token' };
    if (request.state === 'denied') return { error: 'access_denied' };
    if (request.lastPollAt != null && now - request.lastPollAt < request.intervalS * 1000) {
      this.store.recordPoll(deviceCode, now, request.intervalS + SLOW_DOWN_STEP_S);
      return { error: 'slow_down' };
    }
    this.store.recordPoll(deviceCode, now, request.intervalS);
    if (request.state === 'pending') return { error: 'authorization_pending' };
    // Checked again as the key is issued: an account disabled since approval gets none.
    const issued = this.store.issueKey(deviceCode, now, (accountId) => this.accounts.grantOf(accountId) !== null);
    if ('refused' in issued) return { error: issued.refused === 'account' ? 'access_denied' : 'expired_token' };
    const email = this.accounts.store.accountById(issued.accountId)?.email ?? null;
    const expiresInS = Math.floor(this.idleMsOf(request.client, issued.accountId) / 1000);
    return { token: issued.key, expiresInS, email };
  }

  /** The pending request a person typed, or null: unknown, decided or expired all read the same. */
  pending(typed: string): PendingRequest | null {
    const code = normaliseUserCode(typed);
    const request = code ? this.store.deviceByUserCode(code) : null;
    if (!code || !request || request.state !== 'pending' || request.expiresAt < this.now()) return null;
    const { client, host, clientAddress: address, createdAt: startedAt } = request;
    return { userCode: displayUserCode(code), client, host, address, startedAt };
  }

  /** `approve`: the account the approving browser is, checked by the caller just before. */
  decide(typed: string, decision: { approve: string } | { deny: true }): boolean {
    const code = normaliseUserCode(typed);
    return code != null && this.store.decide(code, this.now(), decision);
  }

  /** How long a key issued to `client` for the account lives after its last use: by its class and the account. */
  idleMsOf(client: string, accountId: string): number {
    if (keyClassOf(client) === 'extension') return this.options.extensionIdleMs;
    const installation = this.accounts.store.accountById(accountId)?.installationAdmin === true;
    return installation ? this.options.installationIdleMs : this.options.tokenIdleMs;
  }

  /** Whether the key's class may call the procedure (an unknown key: its grant refuses it, not this). */
  mayCall(key: string, procedure: string): boolean {
    const record = this.store.keyByValue(key);
    return record === null || classMayCall(keyClassOf(record.client), procedure);
  }

  /** The key when it may act now: known, not revoked, used within the idle limit. */
  keyRecord(key: string): CliKey | null {
    const record = this.store.keyByValue(key);
    const now = this.now();
    if (!record || record.revokedAt != null) return null;
    if (now - record.lastUsedAt > this.idleMsOf(record.client, record.accountId)) return null;
    this.store.touch(record, now);
    return record;
  }

  /**
   * The grant of a key's account, read now; null for an unknown, revoked, idle key or a disabled account.
   * A CI key (`fwci_…`, ./ci-keys.ts) has the `ci` role on its sites instead, until it expires or is revoked;
   * an expired one is refused with its own code, so the pipeline's owner learns to replace it.
   */
  grantOf(key: string): Grant | null {
    if (key.startsWith(CI_KEY_PREFIX)) return this.ciGrantOf(key);
    const record = this.keyRecord(key);
    return record ? this.accounts.grantOf(record.accountId) : null;
  }

  private ciGrantOf(key: string): Grant | null {
    const now = this.now();
    const record = this.ciKeys?.usable(key, now) ?? null;
    if (record) return ciGrantOf(record);
    if (this.ciKeys?.expired(key, now)) throw ciKeyExpired();
    return null;
  }

  revoke(key: string): void {
    const record = this.store.keyByValue(key);
    if (record) this.store.revoke(record.id, this.now());
  }
}
