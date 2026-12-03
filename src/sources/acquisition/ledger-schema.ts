// The host ledger's SQLite schema and shapes (ledger.ts). The schema text is unchanged.
import type { DatabaseSync } from 'node:sqlite';

/** The tables of hosts.db (created when missing). */
export const LEDGER_TABLES = `
          CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS blocks (family TEXT NOT NULL, principal TEXT NOT NULL, until_ms INTEGER NOT NULL, reason TEXT NOT NULL, PRIMARY KEY (family, principal));
          CREATE TABLE IF NOT EXISTS windows (family TEXT NOT NULL, principal TEXT NOT NULL, resource TEXT NOT NULL, lim INTEGER NOT NULL, remaining INTEGER NOT NULL, reset_ms INTEGER, observed_ms INTEGER NOT NULL, PRIMARY KEY (family, principal, resource));
          CREATE TABLE IF NOT EXISTS buckets (family TEXT NOT NULL, bucket TEXT NOT NULL, tokens REAL NOT NULL, refreshed_ms INTEGER NOT NULL, PRIMARY KEY (family, bucket));
          CREATE TABLE IF NOT EXISTS slots (id TEXT PRIMARY KEY, family TEXT NOT NULL, pid INTEGER NOT NULL, host TEXT NOT NULL, expires_ms INTEGER NOT NULL);
        `;

export interface BucketSpec {
  /** e.g. 'archive' */
  name: string;
  capacity: number;
  /** Tokens added per minute. */
  perMinute: number;
}

export interface GateRequest {
  family: string;
  principal: string;
  /** Concurrency limit of the family (engine-declared). Infinity: none. */
  concurrency: number;
  bucket?: BucketSpec;
  signal: AbortSignal;
  /** Epoch ms. */
  deadline: number;
  /** A block shorter than this (that fits the deadline) is waited out instead of failing. Default 0. */
  inlineWaitMs?: number;
}

export interface Throttle {
  /** Epoch ms until which the key is blocked. */
  until: number;
  retryAfterMs: number;
  scope: 'principal' | 'host';
}

export interface LedgerOptions {
  /** Directory of hosts.db; null: in-memory only (tests). */
  dir: string | null;
  now?: () => number;
  /** Cancellable wait (tests may replace it). */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  warn?: (message: string) => void;
  /** How long a write waits for another process's lock before falling back (ms; default 2000). */
  busyTimeoutMs?: number;
}

export interface Block {
  until: number;
  reason: string;
}

/** What the ledger's parts need of one ledger: its clock, its shared file, its in-memory mirror and its waiters. */
export interface LedgerCore {
  now(): number;
  shared<T>(fn: (db: DatabaseSync) => T, fallback: T): T;
  tx<T>(db: DatabaseSync, fn: () => T): T;
  readonly blocks: Map<string, Block>;
  readonly windows: Map<string, { limit: number; remaining: number; resetMs: number | null; observed: number }>;
  readonly buckets: Map<string, { tokens: number; refreshed: number }>;
  readonly inflight: Map<string, number>;
  readonly waiters: Set<() => void>;
}
