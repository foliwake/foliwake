// The shared host rate ledger (design §2.7; decisions GA-8, GAQ-2, GAQ-4,
// GAQ-10 … GAQ-15).
//
// One ledger per OS user (default location below, overridable), shared by
// every source of every site of every process of that user on this machine.
// It covers the engine's Git acquisition AND every plugin `op.fetch`.
//
// - Key: (host family, principal). Families are a documented Foliwake policy
//   (hostFamily below), matched on DNS-label boundaries; they group hosts for
//   ACCOUNTING only and never widen network permissions. The principal is an
//   HMAC (local secret key, stored in the ledger, never leaving it) of the
//   stable credential identity — never a rotating access token — or `anon`.
//   Identical credentials under different setting names give one principal.
//   It is an approximation: different tokens can consume one provider quota.
// - Host limits and account limits are kept apart: a block is recorded either
//   for one principal (the response proves the ACCOUNT's window is exhausted)
//   or host-wide (`*`: every other throttling signal), so separate
//   credentials never get around a host-wide limit.
// - A block binds every request of every job — in-flight, queued and new —
//   until it expires. The server's waiting time is never shortened; without
//   one, a default backoff applies. A blocked request fails with
//   SOURCE_RATE_LIMITED and retryAfterMs (never a synthetic HTTP response);
//   only a short wait that fits the deadline is waited out inline.
// - Every real attempt (redirect hops and retries included) passes the gate
//   and is observed. Waiting (blocks, token buckets, concurrency slots)
//   respects cancellation and the operation's deadline.
// - Cross-process: SQLite (WAL, bounded busy timeout, writes in BEGIN
//   IMMEDIATE). If the file cannot be used, the process falls back to
//   in-memory accounting and warns once; a block known in memory is never
//   forgotten (memory is always written through).
// - Stored: families, principals (HMACs), windows, blocks, buckets, slots.
//   Never a credential value, a URL path or a response body.
//
// Documented limits (GAQ-4): separate containers and machines do not share a
// ledger automatically; it is local coordination, not a guarantee of an
// account's whole quota.
import { createHmac, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { DEFAULT_RATE_LIMIT_BACKOFF_MS, MAX_REPORTED_RETRY_AFTER_MS } from '../plugin-api.js';
import { AcquisitionError, cancelled, deadlinePassed, fail } from './errors.js';
import { openDatabase } from './sqlite.js';
import { defaultLedgerDir } from './ledger-hosts.js';
import { type HeaderBag, header, parseRetryAfter, windowsOf } from './ledger-headers.js';
import { type Block, type BucketSpec, type GateRequest, LEDGER_TABLES, type LedgerCore, type LedgerOptions, type Throttle } from './ledger-schema.js';
import * as blocks from './ledger-blocks.js';
import * as rates from './ledger-windows.js';
import * as slots from './ledger-slots.js';
import { realSleep } from './ledger-slots.js';

export { HOST_FAMILIES, defaultLedgerDir, hostFamily } from './ledger-hosts.js';
export { parseRetryAfter, windowsOf } from './ledger-headers.js';
export type { BucketSpec, GateRequest, LedgerOptions, Throttle } from './ledger-schema.js';

/** Waiting time applied when a throttling response gives none (ms). */
export const DEFAULT_BACKOFF_MS = DEFAULT_RATE_LIMIT_BACKOFF_MS;
/** A plugin-reported block lasts at least this long (ms). */
export const MIN_REPORTED_BLOCK_MS = 1000;
/**
 * Server waits are never shortened (GAQ-11): a valid Retry-After, rate-limit
 * reset or plugin report is recorded as given, however long. Only MALFORMED
 * values are not trusted: a Retry-After that is neither 1–10 decimal digits
 * nor an HTTP date (e.g. negative, fractional, 11+ digits ≈ beyond 317 years)
 * is ignored and the default backoff applies; a plugin report must be a
 * finite number of ms within MAX_REPORTED_WAIT_MS or report() is refused.
 */
export const MAX_REPORTED_WAIT_MS = MAX_REPORTED_RETRY_AFTER_MS;
const BUSY_TIMEOUT_MS = 2000;
const SCHEMA_VERSION = '1';

// ---------------------------------------------------------------- the ledger

export class HostLedger {
  readonly dir: string | null;
  readonly #now: () => number;
  readonly #sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly #warn: (message: string) => void;
  #db: DatabaseSync | null = null;
  #warned = false;
  #key: Buffer;
  // In-memory mirror (always written; the only store after a fallback).
  readonly #blocks = new Map<string, Block>();
  readonly #windows = new Map<string, { limit: number; remaining: number; resetMs: number | null; observed: number }>();
  readonly #buckets = new Map<string, { tokens: number; refreshed: number }>();
  readonly #inflight = new Map<string, number>();
  readonly #waiters = new Set<() => void>();
  /** Attempts that passed the gate, per family (tests and diagnostics). */
  readonly attempts = new Map<string, number>();
  readonly #core: LedgerCore = {
    now: () => this.#now(),
    shared: <T>(fn: (db: DatabaseSync) => T, fallback: T): T => this.#shared(fn, fallback),
    tx: <T>(db: DatabaseSync, fn: () => T): T => this.#tx(db, fn),
    blocks: this.#blocks,
    windows: this.#windows,
    buckets: this.#buckets,
    inflight: this.#inflight,
    waiters: this.#waiters,
  };

  constructor(options: LedgerOptions) {
    this.dir = options.dir;
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? realSleep;
    this.#warn = options.warn ?? ((m) => process.emitWarning(m));
    this.#key = randomBytes(32);
    if (options.dir !== null) {
      try {
        mkdirSync(options.dir, { recursive: true, mode: 0o700 });
        // Private to the OS user: the file holds the HMAC key (SQLite gives -wal/-shm the same mode).
        const file = path.join(options.dir, 'hosts.db');
        closeSync(openSync(file, 'a', 0o600));
        chmodSync(file, 0o600);
        const db = openDatabase(
          file,
          options.busyTimeoutMs ?? BUSY_TIMEOUT_MS,
          LEDGER_TABLES,
        );
        this.#key = this.#tx(db, () => {
          const row = db.prepare("SELECT value FROM meta WHERE key = 'hmac_key'").get() as { value: string } | undefined;
          if (row) return Buffer.from(row.value, 'base64');
          const fresh = randomBytes(32);
          db.prepare("INSERT INTO meta (key, value) VALUES ('hmac_key', ?), ('schema', ?)").run(fresh.toString('base64'), SCHEMA_VERSION);
          return fresh;
        });
        this.#db = db;
      } catch {
        this.#fallback('the shared host ledger could not be opened');
      }
    }
  }

  #tx<T>(db: DatabaseSync, fn: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // already rolled back
      }
      throw error;
    }
  }

  // Runs `fn` on the shared file; on failure switches to in-memory accounting (warned once).
  #shared<T>(fn: (db: DatabaseSync) => T, fallback: T): T {
    const db = this.#db;
    if (!db) return fallback;
    try {
      return fn(db);
    } catch {
      this.#fallback('the shared host ledger became unavailable');
      return fallback;
    }
  }

  #fallback(why: string): void {
    try {
      this.#db?.close();
    } catch {
      // closing a broken handle
    }
    this.#db = null;
    if (this.#warned) return;
    this.#warned = true;
    this.#warn(`${why}${this.dir ? ` (${this.dir})` : ''}; rate limits are now accounted in this process only: blocks (with the longest deadline), rate windows and bucket states this process has already seen are kept; changes other processes make afterwards are not seen, and concurrency slots count this process only`);
  }

  /** True while hosts.db is in use (false after a fallback or for an in-memory ledger). */
  get shared(): boolean {
    return this.#db !== null;
  }

  close(): void {
    try {
      this.#db?.close();
    } catch {
      // ignore
    }
    this.#db = null;
  }

  // ---------------------------------------------------------------- principals (GAQ-12)

  /**
   * The principal of a stable credential identity (e.g. the configured
   * credential values of a source; a Git token): an HMAC with this ledger's
   * local key. Order and setting names do not matter. No values: `anon`.
   */
  principal(identity: readonly string[]): string {
    const values = [...new Set(identity.filter((v) => typeof v === 'string' && v.length > 0))].sort();
    if (values.length === 0) return 'anon';
    const mac = createHmac('sha256', this.#key);
    for (const v of values) mac.update(`${Buffer.byteLength(v)}:`).update(v);
    return `p_${mac.digest('hex').slice(0, 32)}`;
  }

  // ---------------------------------------------------------------- blocks

  /** The block in force for (family, principal), host-wide blocks included; null when none. */
  blocked(family: string, principal: string): (Block & { retryAfterMs: number }) | null {
    return blocks.blocked(this.#core, family, principal);
  }

  /** Records a block; an existing longer block is never shortened. */
  block(family: string, principal: string, waitMs: number, reason: string): Throttle {
    return blocks.block(this.#core, family, principal, waitMs, reason);
  }

  // ---------------------------------------------------------------- observation

  /**
   * Records what one real response says: rate windows, and — for a
   * throttling response — a block. Throttling: 429; 403 with Retry-After or
   * an exhausted window (not every 403); 503 with Retry-After. Scope: the
   * principal when the response proves that account's window is exhausted,
   * otherwise host-wide. Returns the block, or null.
   */
  observe(family: string, principal: string, status: number, headers: HeaderBag): Throttle | null {
    const now = this.#now();
    const windows = windowsOf(headers);
    for (const w of windows) this.#recordWindow(family, principal, w, now);
    const retryAfter = parseRetryAfter(header(headers, 'retry-after'), now);
    const exhausted = windows.find((w) => w.remaining === 0);
    const throttled = status === 429 || (status === 403 && (retryAfter !== null || exhausted !== undefined)) || (status === 503 && retryAfter !== null);
    if (!throttled) return null;
    const resetWait = exhausted?.resetMs != null ? Math.max(0, exhausted.resetMs - now) : null;
    // The server's time is never shortened; without one, the default backoff.
    const wait = Math.max(retryAfter ?? 0, resetWait ?? 0) || (retryAfter === null && resetWait === null ? DEFAULT_BACKOFF_MS : 0);
    const scope = status !== 503 && exhausted !== undefined ? principal : '*';
    return this.block(family, scope, wait, `HTTP ${status}`);
  }

  /**
   * Plugin-reported throttling (GAQ-11, C-1/C-2), already tied by the caller
   * to one real request (its family and principal). `retryAfterMs` null:
   * default backoff. A server time on that response is never shortened.
   * `scope` 'host' records the block for every principal of the family (a
   * conservative approximation of a provider-side shared quota). Returns the
   * EFFECTIVE block for (family, principal) after merging — account and
   * host-wide blocks, also longer ones recorded before or elsewhere.
   */
  report(family: string, principal: string, retryAfterMs: number | null, serverMs: number | null, scope: 'account' | 'host' = 'account'): Throttle {
    const wait = Math.max(retryAfterMs ?? DEFAULT_BACKOFF_MS, serverMs ?? 0, MIN_REPORTED_BLOCK_MS);
    const recorded = this.block(family, scope === 'host' ? '*' : principal, wait, 'reported by the plugin');
    const effective = this.blocked(family, principal);
    return effective && effective.until > recorded.until ? { until: effective.until, retryAfterMs: effective.retryAfterMs, scope: recorded.scope } : recorded;
  }

  #recordWindow(family: string, principal: string, w: { resource: string; limit: number; remaining: number; resetMs: number | null }, now: number): void {
    return rates.recordWindow(this.#core, family, principal, w, now);
  }

  /**
   * The smallest known remaining request budget of (family, principal) whose
   * window has not reset yet, or null when unknown.
   */
  remaining(family: string, principal: string): { limit: number; remaining: number; resetMs: number | null } | null {
    return rates.remaining(this.#core, family, principal);
  }

  // ---------------------------------------------------------------- token buckets

  /** Tokens available now in a family's bucket (no change). */
  tokens(family: string, bucket: BucketSpec): number {
    return this.#takeToken(family, bucket, false).tokens;
  }

  // Refill, then take one token when `take` and one is available. Returns the tokens left and the wait for the next one.
  #takeToken(family: string, bucket: BucketSpec, take: boolean): { ok: boolean; tokens: number; waitMs: number } {
    return rates.takeToken(this.#core, family, bucket, take);
  }

  // ---------------------------------------------------------------- concurrency slots

  #releaseSlot(family: string, limit: number, id: string): void {
    return slots.releaseSlot(this.#core, family, limit, id);
  }

  // ---------------------------------------------------------------- the gate

  /**
   * Admits one real attempt: no block in force (a short one that fits the
   * deadline is waited out), a bucket token when the family has a bucket, and
   * a concurrency slot. Returns the slot's release function (idempotent).
   * Throws SOURCE_RATE_LIMITED (retryAfterMs), SOURCE_CANCELLED, or
   * SOURCE_LIMIT_EXCEEDED when the deadline passes while waiting.
   */
  async gate(request: GateRequest): Promise<() => void> {
    const { family, principal, signal, deadline } = request;
    const inline = request.inlineWaitMs ?? 0;
    // Blocks are checked before AND after waiting for a bucket token or a slot: a block recorded
    // while this request was queued binds it too (it never goes out).
    for (;;) {
      await this.#waitOutBlock(family, principal, inline, signal, deadline);
      if (request.bucket) {
        for (;;) {
          const t = this.#takeToken(family, request.bucket, true);
          if (t.ok) break;
          if (this.#now() + t.waitMs >= deadline) throw fail('SOURCE_RATE_LIMITED', `the ${request.bucket.name} limit of ${family} (${request.bucket.perMinute}/min) has no capacity before the deadline`, { retryAfterMs: t.waitMs });
          await this.#sleep(t.waitMs, signal);
        }
      }
      const id = randomBytes(12).toString('hex');
      try {
        await this.#waitSlot(family, request.concurrency, id, signal, deadline);
      } catch (error) {
        if (request.bucket) this.#refundToken(family, request.bucket);
        throw error;
      }
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        this.#releaseSlot(family, request.concurrency, id);
      };
      if (this.blocked(family, principal)) {
        release();
        if (request.bucket) this.#refundToken(family, request.bucket);
        continue;
      }
      this.attempts.set(family, (this.attempts.get(family) ?? 0) + 1);
      return release;
    }
  }

  async #waitOutBlock(family: string, principal: string, inline: number, signal: AbortSignal, deadline: number): Promise<void> {
    for (;;) {
      if (signal.aborted) throw cancelled();
      if (this.#now() >= deadline) throw deadlinePassed();
      const block = this.blocked(family, principal);
      if (!block) return;
      if (block.retryAfterMs <= inline && this.#now() + block.retryAfterMs < deadline) {
        await this.#sleep(block.retryAfterMs, signal);
        continue;
      }
      throw fail('SOURCE_RATE_LIMITED', `the host's rate limit is in force (${family}); retry later`, { retryAfterMs: block.retryAfterMs });
    }
  }

  async #waitSlot(family: string, concurrency: number, id: string, signal: AbortSignal, deadline: number): Promise<void> {
    return slots.waitSlot(this.#core, family, concurrency, id, signal, deadline);
  }

  // Gives back a bucket token that was taken for a request that never went out.
  #refundToken(family: string, bucket: BucketSpec): void {
    return rates.refundToken(this.#core, family, bucket);
  }
}

// ---------------------------------------------------------------- process-wide instances

const LEDGERS = new Map<string, HostLedger>();

/**
 * The process-wide ledger of a directory (every source of every site in this
 * process shares it). `null`: the default per-user location.
 */
export function sharedLedger(dir: string | null = null, options: Omit<LedgerOptions, 'dir'> = {}): HostLedger {
  const resolved = path.resolve(dir ?? defaultLedgerDir());
  let ledger = LEDGERS.get(resolved);
  if (!ledger) {
    ledger = new HostLedger({ ...options, dir: resolved });
    LEDGERS.set(resolved, ledger);
  }
  return ledger;
}

export { AcquisitionError };
