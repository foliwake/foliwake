// One writer per state directory.
//
// The publisher and the branch manager keep in-flight operations in SQLite
// and resume them in recover(). Two processes on the same state — e.g.
// `recover` while `publish` is between commit_pending and its CAS — would both
// drive the same operation. Every mutating call therefore holds a lease row in
// the state database for its duration:
//
// - acquire and takeover happen inside one BEGIN IMMEDIATE transaction, so two
//   processes can never both see the lease free (no check-then-act race);
// - a lease whose holder process no longer exists on this host is taken over
//   (crash, kill -9, power loss); a live holder is waited for, up to
//   `waitMs`, then the call fails with STATE_LOCKED naming the holder;
// - the lease is re-entrant for calls nested inside a holding call (an
//   operation that runs its own immediate invalidations; tracked with
//   AsyncLocalStorage, so concurrent calls on one instance still exclude each
//   other) and released in `finally`, and on process exit. One storage serves
//   every lock of the process: each enabled AsyncLocalStorage instance stays
//   registered for the life of the process and adds work to every promise and
//   fs call, so a storage per lock made a long-running server slower with every
//   operation it had opened.
//
// A holder counts as dead when its pid is not running, when the pid is this
// process's own but no lease of this process carries that owner (PID reuse,
// e.g. a container restarted with the same low pid), or when the running
// process with that pid started at another time than the holder recorded (PID
// reused by another program). Read-only calls (status, list, resolve) never
// take the lease. One held from another host name cannot be checked and is
// never taken over automatically: `foliwake operation recover --break-lock` removes it
// after the operator has made sure that process is gone.
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import type { DatabaseSync } from 'node:sqlite';

import { rollBack } from './sqlite-transaction.js';
import { addMissingColumn } from './sqlite-columns.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS state_lock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner TEXT NOT NULL,
  pid INTEGER NOT NULL,
  host TEXT NOT NULL,
  command TEXT,
  acquired_at TEXT NOT NULL,
  proc_start INTEGER
);
`;

// Leases held by this process, across all lock instances and databases.
const HELD = new Set<string>();
// The leases of the calls the current async context runs inside, by lock.
// Module-level on purpose: one instance per process, never one per lock.
type InsideLeases = ReadonlyMap<object, string>;
const INSIDE = new AsyncLocalStorage<InsideLeases>();

/**
 * True when the current call runs inside a call that still holds `lock`'s lease.
 * A callback left behind by a finished call inherits that call's lease, already released:
 * it takes its own. Every lease has a new owner, so another call's lease is never mistaken for it.
 */
function insideLease(lock: object): boolean {
  const owner = INSIDE.getStore()?.get(lock);
  return owner !== undefined && HELD.has(owner);
}

/** The inherited leases still held; released ones would pile up in a chain of detached callbacks. */
function heldLeases(): Map<object, string> {
  const inherited = INSIDE.getStore() ?? new Map<object, string>();
  return new Map([...inherited].filter(([, owner]) => HELD.has(owner)));
}

/** Runs `fn` with `lock`'s lease added to the held leases of the current context. */
function runWithLease<T>(lock: object, owner: string, fn: () => Promise<T>): Promise<T> {
  const leases = heldLeases();
  leases.set(lock, owner);
  return INSIDE.run(leases, fn);
}

// Start time of this process (ms since the epoch, second resolution).
const OWN_START = Math.round((Date.now() - process.uptime() * 1000) / 1000) * 1000;

/** The lease row: who holds the state directory. */
export interface LeaseHolder {
  owner: string;
  pid: number;
  host: string;
  command: string | null;
  acquired_at: string;
  proc_start: number | null;
}

// SQLite returns loosely typed rows; the lease table is ours, but a row is
// still checked before it is trusted.
function toHolder(row: unknown): LeaseHolder | null {
  if (row === undefined || row === null || typeof row !== 'object') return null;
  const r = row as Record<string, unknown>;
  const integer = (value: unknown): number | null =>
    typeof value === 'number' ? value : typeof value === 'bigint' ? Number(value) : null;
  const pid = integer(r.pid);
  if (typeof r.owner !== 'string' || pid === null || typeof r.host !== 'string' || typeof r.acquired_at !== 'string') {
    throw new Error('state_lock row is malformed');
  }
  return {
    owner: r.owner,
    pid,
    host: r.host,
    command: typeof r.command === 'string' ? r.command : null,
    acquired_at: r.acquired_at,
    proc_start: integer(r.proc_start),
  };
}

/** Start time (ms) of a running process, or null when it cannot be read. */
export function processStart(pid: number): number | null {
  if (pid === process.pid) return OWN_START;
  if (process.platform === 'win32') return null;
  try {
    const text = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).trim();
    const ms = Date.parse(`${text} UTC`);
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

// Same host only (the caller checks). A holder without a recorded start time
// (older lease) is judged by its pid alone.
export function holderDead(
  holder: LeaseHolder,
  {
    alive = processAlive,
    startOf = processStart,
  }: { alive?: (pid: number) => boolean; startOf?: (pid: number) => number | null } = {},
): boolean {
  if (holder.pid === process.pid) return !HELD.has(holder.owner);
  if (!alive(holder.pid)) return true;
  if (holder.proc_start == null) return false;
  const started = startOf(holder.pid);
  return started !== null && Math.abs(started - holder.proc_start) > 2000;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class StateLockedError extends Error {
  readonly code = 'STATE_LOCKED';
  readonly holder: LeaseHolder;

  constructor(holder: LeaseHolder, waitedMs: number) {
    super(
      `Another command holds this state directory: pid ${holder.pid} on ${holder.host}` +
        `${holder.command ? ` (${holder.command})` : ''} since ${holder.acquired_at}; waited ${Math.round(waitedMs / 1000)} s. ` +
        'Wait for it to finish and retry. Nothing was changed.',
    );
    this.name = 'StateLockedError';
    this.holder = holder;
  }
}

/** True when `pid` names a running process on this host. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface StateLockOptions {
  waitMs?: number;
  pollMs?: number;
  label?: string | null;
  now?: () => Date;
  alive?: (pid: number) => boolean;
  startOf?: (pid: number) => number | null;
}

export interface StateLock {
  /** Runs `fn` while holding the lease (nested calls reuse the caller's). */
  run<T>(command: string, fn: () => Promise<T>): Promise<T>;
  holder(): LeaseHolder | null;
  /** Drops leases still held (close()). */
  dispose(): void;
}

/** Creates the lease table, or adds the start-time column to an older one. */
function ensureSchema(db: DatabaseSync): void {
  db.exec(SCHEMA);
  addMissingColumn(db, 'state_lock', 'proc_start', 'INTEGER');
}

function readHolder(db: DatabaseSync): LeaseHolder | null {
  const row = db.prepare('SELECT owner, pid, host, command, acquired_at, proc_start FROM state_lock WHERE id = 1');
  return toHolder(row.get());
}

/** The lease as it stands, whoever has it, without making or changing anything; null: nobody has it. */
export function readStateLock(db: DatabaseSync): LeaseHolder | null {
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'state_lock'").get();
  return has === undefined ? null : toHolder(db.prepare('SELECT * FROM state_lock WHERE id = 1').get());
}

/** `db` is the state database (publisher or branch manager). */
export function createStateLock(
  db: DatabaseSync,
  {
    waitMs = 60000,
    pollMs = 50,
    label = null,
    now = () => new Date(),
    alive = processAlive,
    startOf = processStart,
  }: StateLockOptions = {},
): StateLock {
  ensureSchema(db);
  const host = os.hostname();
  const identity = {}; // this lock's key in INSIDE
  const held = new Set<string>(); // owners of leases this instance holds right now

  const read = (): LeaseHolder | null => readHolder(db);

  // One atomic attempt: null when the lease is `owner`'s now, otherwise its holder.
  function attempt(owner: string, command: string | null): LeaseHolder | null {
    db.exec('BEGIN IMMEDIATE');
    try {
      const holder = read();
      const free = !holder || (holder.host === host && holderDead(holder, { alive, startOf }));
      if (free) {
        db.prepare(
          'INSERT OR REPLACE INTO state_lock (id, owner, pid, host, command, acquired_at, proc_start) VALUES (1, ?, ?, ?, ?, ?, ?)',
        ).run(owner, process.pid, host, command ?? label, now().toISOString(), OWN_START);
      }
      db.exec('COMMIT');
      return free ? null : holder;
    } catch (error) {
      rollBack(db);
      throw error;
    }
  }

  function releaseRow(owner: string): void {
    held.delete(owner);
    HELD.delete(owner);
    try {
      db.prepare('DELETE FROM state_lock WHERE id = 1 AND owner = ?').run(owner);
    } catch {
      // database already closed: the lease is stale and will be taken over
    }
  }
  const onExit = () => {
    for (const owner of [...held]) releaseRow(owner);
  };

  async function acquire(command: string | null): Promise<string> {
    const owner = `${process.pid}-${randomBytes(8).toString('hex')}`;
    const started = Date.now();
    for (;;) {
      const holder = attempt(owner, command);
      if (!holder) break;
      const waited = Date.now() - started;
      if (waited >= waitMs) throw new StateLockedError(holder, waited);
      await sleep(Math.min(pollMs, Math.max(1, waitMs - waited)));
    }
    if (held.size === 0) process.on('exit', onExit);
    held.add(owner);
    HELD.add(owner);
    return owner;
  }

  function release(owner: string): void {
    releaseRow(owner);
    if (held.size === 0) process.off('exit', onExit);
  }

  return {
    /** Runs `fn` while holding the lease (nested calls reuse the caller's). */
    async run<T>(command: string, fn: () => Promise<T>): Promise<T> {
      if (insideLease(identity)) return fn();
      const owner = await acquire(command);
      try {
        return await runWithLease(identity, owner, fn);
      } finally {
        release(owner);
      }
    },
    holder: read,
    /** Drops leases still held (close()). */
    dispose() {
      for (const owner of [...held]) release(owner);
    },
  };
}

/**
 * Removes the lease of `dbPath` whoever holds it (`recover --break-lock`).
 * Returns the removed holder or null. Only for a holder known to be gone.
 */
export function breakStateLock(db: DatabaseSync): LeaseHolder | null {
  db.exec(SCHEMA);
  const holder = toHolder(
    db.prepare('SELECT owner, pid, host, command, acquired_at FROM state_lock WHERE id = 1').get(),
  );
  if (holder) db.prepare('DELETE FROM state_lock WHERE id = 1 AND owner = ?').run(holder.owner);
  return holder;
}
