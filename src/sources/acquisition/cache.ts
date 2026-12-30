// Persistent acquisition cache per site and source binding (design §3;
// decisions GA-4, GAQ-7).
//
//   <stateDir>/sources/<source>/acquisition/<bkey>/
//     cache.db            SQLite (WAL): meta, objects, listings, listing_entries, results, leases
//     objects/<oid[0:2]>/<oid>   blob bytes named by their Git blob id (0600, dirs 0700)
//     tmp/<lease>/        in-flight downloads of one acquire lease (0700)
//   bkey = sha256(provider \0 canonical repository \0 subfolder)[0:16]
//
// - Isolation: inside the site's state directory, one directory per source
//   binding; never shared between sites, sources or bindings (private
//   content never crosses a credential or site boundary). No token, signed
//   URL or response body is ever stored here.
// - Writers: metadata changes in BEGIN IMMEDIATE transactions (SQLite
//   serialises writers across processes); one exclusive `acquire` lease per
//   binding (a second sync waits, bounded by its deadline, then reuses the
//   result); `read` leases pin results for sessions. Leases record pid, host
//   name and an expiry (the job deadline plus a grace): a lease of a dead pid
//   on this host, or past its expiry, is dead. No subprocess is used.
// - Objects: streamed to tmp/<lease>/<n>, hashed while streaming, fsynced,
//   renamed to objects/xx/<oid> (atomic, idempotent: the name is the
//   content), then the row is upserted. Temporary bytes count against their
//   own limit (the job's disk budget, GAQ-7) exactly, since we write them.
// - A complete result (commit, tree, listing, selection) is inserted, and
//   made `current`, in ONE transaction after every readable object row
//   exists and its file has the recorded size. pin() only sees committed,
//   complete results.
// - GC (under the acquire lease): unretained results go first (retained:
//   current + the last keepResults, and every result with a live lease);
//   then unreferenced objects, least recently used first, until the cache
//   is under its bound. Objects of retained results are NEVER deleted: if
//   they alone exceed the bound, GC reports it (ACQUISITION_CACHE_OVER_LIMIT).
// - Recovery on the acquire lease: dead leases and their tmp/ removed,
//   orphan object files verified and adopted (or deleted), rows without
//   files dropped (their results marked broken), broken results dropped.
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readdirSync, rmSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { AcquisitionError, fail } from './errors.js';
import { openDatabase, retryWhileBusy } from './sqlite.js';
import type { TreeRow } from './githash.js';
import { BUSY_TIMEOUT_MS, type Binding, CACHE_SCHEMA, CACHE_TABLES, type CacheOptions, type CacheResult, type Lease, type TempObject } from './cache-schema.js';
import { type CacheCore, HELD, HOST_NAME, num, pidAlive } from './cache-leases.js';
import * as leases from './cache-leases.js';
import { statOrNull } from './cache-objects.js';
import * as objects from './cache-objects.js';

export { CACHE_SCHEMA } from './cache-schema.js';
export type { Binding, CacheOptions, CacheResult, Lease, TempObject } from './cache-schema.js';
export { LEASE_GRACE_MS } from './cache-leases.js';

export function bindingKey(b: Binding): string {
  return createHash('sha256').update(`${b.provider}\0${b.repository}\0${b.subfolder}`).digest('hex').slice(0, 16);
}

export function acquisitionRoot(stateDir: string, sourceId: string): string {
  return path.join(stateDir, 'sources', sourceId, 'acquisition');
}

export class AcquisitionCache {
  readonly dir: string;
  readonly binding: Binding;
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  readonly #maxCacheBytes: number;
  readonly #keepResults: number;
  readonly #core: CacheCore;

  private constructor(dir: string, db: DatabaseSync, options: CacheOptions) {
    this.dir = dir;
    this.binding = options.binding;
    this.#db = db;
    this.#now = options.now ?? Date.now;
    this.#maxCacheBytes = options.maxCacheBytes;
    this.#keepResults = Math.max(1, options.keepResults);
    this.#core = { dir, db, now: this.#now, tx: <T>(fn: () => T): T => this.#tx(fn), tempCounter: 0 };
  }

  /** Opens (or creates, or rebuilds on a schema/binding mismatch) the cache of one binding. */
  static open(options: CacheOptions): AcquisitionCache {
    const dir = path.join(options.root, bindingKey(options.binding));
    mkdirSync(path.join(dir, 'objects'), { recursive: true, mode: 0o700 });
    mkdirSync(path.join(dir, 'tmp'), { recursive: true, mode: 0o700 });
    const meta = JSON.stringify({ schema: CACHE_SCHEMA, ...options.binding });
    let db = AcquisitionCache.#connect(dir);
    let stored: string | undefined;
    try {
      stored = (db.prepare("SELECT value FROM meta WHERE key = 'binding'").get() as { value: string } | undefined)?.value;
    } catch {
      stored = undefined;
    }
    if (stored !== undefined && stored !== meta) {
      // Another schema or binding text under this directory name: the cache is ignored and rebuilt.
      db.close();
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(path.join(dir, 'objects'), { recursive: true, mode: 0o700 });
      mkdirSync(path.join(dir, 'tmp'), { recursive: true, mode: 0o700 });
      db = AcquisitionCache.#connect(dir);
    }
    const conn = db;
    retryWhileBusy(conn, () => {
      conn.exec('BEGIN IMMEDIATE');
      try {
        conn.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('binding', ?)").run(meta);
        conn.exec('COMMIT');
      } catch (error) {
        conn.exec('ROLLBACK');
        throw error;
      }
    });
    return new AcquisitionCache(dir, db, options);
  }

  static #connect(dir: string): DatabaseSync {
    const file = path.join(dir, 'cache.db');
    closeSync(openSync(file, 'a', 0o600));
    return openDatabase(file, BUSY_TIMEOUT_MS, CACHE_TABLES);
  }

  close(): void {
    try {
      this.#db.close();
    } catch {
      // already closed
    }
  }

  #tx<T>(fn: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.#db.exec('COMMIT');
      return out;
    } catch (error) {
      try {
        this.#db.exec('ROLLBACK');
      } catch {
        // rolled back already
      }
      throw error;
    }
  }

  // ---------------------------------------------------------------- leases

  #liveLeases(): Array<{ id: string; kind: string; result_id: number | null }> {
    return leases.liveLeases(this.#core);
  }

  /**
   * The exclusive acquire lease of this binding. Waits (bounded by the
   * deadline and the signal) while another live job holds it.
   */
  async takeAcquireLease(deadline: number, signal: AbortSignal): Promise<Lease> {
    return leases.takeAcquireLease(this.#core, deadline, signal);
  }

  /** A read lease on a result (from pin() until the session ends). */
  takeReadLease(resultId: number, deadline: number): Lease {
    return leases.takeReadLease(this.#core, resultId, deadline);
  }

  /** Releases a lease (idempotent); an acquire lease's temp folder is removed. */
  release(lease: Lease): void {
    return leases.release(this.#core, lease);
  }

  // ---------------------------------------------------------------- recovery

  /** Crash recovery (call while holding the acquire lease). */
  recover(): { orphansAdopted: number; orphansRemoved: number; rowsDropped: number } {
    return objects.recover(this.#core);
  }

  // ---------------------------------------------------------------- objects

  objectPath(oid: string): string {
    return objects.objectPath(this.#core, oid);
  }

  /** Present and complete: the row exists and the file has the recorded size. */
  hasObject(oid: string): boolean {
    return objects.hasObject(this.#core, oid);
  }

  objectInfo(oid: string): { size: number; lfs: boolean } | null {
    return objects.objectInfo(this.#core, oid);
  }

  /**
   * A temp object of the acquire lease. `size`: the listed size (null:
   * unknown, GitLab). `counter`: the lease's temp-byte accounting (its own
   * limit, GAQ-7); `maxBytes`: the per-blob cap.
   */
  tempObject(lease: Lease, size: number | null, counter: { bytes: number; max: number }, maxBytes: number): TempObject {
    return objects.tempObject(this.#core, lease, size, counter, maxBytes);
  }

  /**
   * The stored bytes of `oid`, re-hashed. A missing or corrupt object is
   * evicted (row and file; results referencing it are marked broken) and
   * SOURCE_UNAVAILABLE (retryable) is thrown.
   */
  async readObject(oid: string): Promise<Uint8Array> {
    return objects.readObject(this.#core, oid);
  }

  /** A blob found larger than the per-blob cap while downloading (GitLab lists no sizes): never stored. */
  markOversize(oid: string, size: number): void {
    return objects.markOversize(this.#core, oid, size);
  }

  /** The known (lower bound of the) size of an oversize blob, or null. */
  oversize(oid: string): number | null {
    return objects.oversize(this.#core, oid);
  }

  // ---------------------------------------------------------------- listings

  findListing(treeOid: string): number | null {
    const row = this.#db.prepare('SELECT id FROM listings WHERE tree_oid = ?').get(treeOid) as { id: number } | undefined;
    return row ? num(row.id) : null;
  }

  /** Stores a VERIFIED listing (idempotent per tree id). */
  saveListing(treeOid: string, rows: readonly TreeRow[]): number {
    return this.#tx(() => {
      const existing = this.#db.prepare('SELECT id FROM listings WHERE tree_oid = ?').get(treeOid) as { id: number } | undefined;
      if (existing) return num(existing.id);
      const id = num(this.#db.prepare('INSERT INTO listings (tree_oid, created_at) VALUES (?, ?)').run(treeOid, this.#now()).lastInsertRowid);
      const insert = this.#db.prepare('INSERT INTO listing_entries (listing_id, seq, path, mode, type, oid, size) VALUES (?, ?, ?, ?, ?, ?, ?)');
      rows.forEach((r, i) => insert.run(id, i, r.path, r.mode, r.type, r.oid, r.size));
      return id;
    });
  }

  listingRows(listingId: number): TreeRow[] {
    return (this.#db.prepare('SELECT path, mode, type, oid, size FROM listing_entries WHERE listing_id = ? ORDER BY seq').all(listingId) as Array<{ path: string; mode: string; type: TreeRow['type']; oid: string; size: number | null }>).map((r) => ({ path: r.path, mode: r.mode, type: r.type, oid: r.oid, size: r.size === null ? null : num(r.size) }));
  }

  // ---------------------------------------------------------------- results

  #result(row: { id: number; commit_id: string; tree_oid: string; listing_id: number; selection: string } | undefined): CacheResult | null {
    return row ? { id: num(row.id), commit: row.commit_id, treeOid: row.tree_oid, listingId: num(row.listing_id), selection: row.selection } : null;
  }

  current(): CacheResult | null {
    const id = (this.#db.prepare("SELECT value FROM meta WHERE key = 'current'").get() as { value: string } | undefined)?.value;
    if (id === undefined) return null;
    return this.#result(this.#db.prepare("SELECT * FROM results WHERE id = ? AND state = 'complete'").get(Number(id)) as never);
  }

  /** Makes an existing complete result the current one (a reused older result, short circuit A). */
  makeCurrent(id: number): void {
    this.#tx(() => this.#db.prepare("INSERT INTO meta (key, value) VALUES ('current', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(String(id)));
  }

  /** The newest complete result for this commit (or tree) and selection. */
  findResult(where: { commit?: string; treeOid?: string; selection: string }): CacheResult | null {
    if (where.commit !== undefined) return this.#result(this.#db.prepare("SELECT * FROM results WHERE commit_id = ? AND selection = ? AND state = 'complete' ORDER BY id DESC LIMIT 1").get(where.commit, where.selection) as never);
    return this.#result(this.#db.prepare("SELECT * FROM results WHERE tree_oid = ? AND selection = ? AND state = 'complete' ORDER BY id DESC LIMIT 1").get(where.treeOid ?? '', where.selection) as never);
  }

  /** Completeness check (design §3.4): every readable object has its row and a file of the recorded size. */
  complete(readable: Iterable<string>): boolean {
    for (const oid of readable) if (!this.hasObject(oid)) return false;
    return true;
  }

  /**
   * Inserts a complete result and makes it current, in one transaction,
   * after checking every readable object (row + file size). Throws when one
   * is missing (nothing is published).
   */
  publishResult(r: { commit: string; treeOid: string; listingId: number; selection: string; readable: Iterable<string> }): CacheResult {
    const readable = [...r.readable];
    return this.#tx(() => {
      for (const oid of readable) {
        const row = this.#db.prepare('SELECT size FROM objects WHERE oid = ?').get(oid) as { size: number } | undefined;
        const st = statOrNull(this.objectPath(oid));
        if (!row || st === null || st.size !== num(row.size)) throw fail('SOURCE_UNAVAILABLE', 'a downloaded object vanished before the result was published; sync again', { retryable: true });
      }
      const id = num(this.#db.prepare("INSERT INTO results (commit_id, tree_oid, listing_id, selection, state, created_at) VALUES (?, ?, ?, ?, 'complete', ?)").run(r.commit, r.treeOid, r.listingId, r.selection, this.#now()).lastInsertRowid);
      this.#db.prepare("INSERT INTO meta (key, value) VALUES ('current', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(String(id));
      return { id, commit: r.commit, treeOid: r.treeOid, listingId: r.listingId, selection: r.selection };
    });
  }

  /** Reads/writes a small meta flag (e.g. the once-per-binding link diagnostic). */
  flag(key: string, value?: string): string | null {
    if (value === undefined) return (this.#db.prepare('SELECT value FROM meta WHERE key = ?').get(`flag:${key}`) as { value: string } | undefined)?.value ?? null;
    this.#tx(() => this.#db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(`flag:${key}`, value));
    return value;
  }

  // ---------------------------------------------------------------- GC

  /** Total bytes of stored objects. */
  storedBytes(): number {
    return num((this.#db.prepare('SELECT COALESCE(SUM(size), 0) AS n FROM objects').get() as { n: number }).n);
  }

  /**
   * Bounded GC (call while holding the acquire lease). Returns what was
   * deleted and whether the retained set alone exceeds the bound.
   */
  async gc(): Promise<{ resultsDeleted: number; objectsDeleted: number; bytes: number; overLimit: boolean }> {
    const plan = this.#tx(() => {
      const current = this.current();
      const leased = new Set(this.#liveLeases().map((l) => l.result_id).filter((v): v is number => v !== null).map(num));
      const complete = (this.#db.prepare("SELECT id FROM results WHERE state = 'complete' ORDER BY id DESC").all() as Array<{ id: number }>).map((r) => num(r.id));
      const retained = new Set<number>([...(current ? [current.id] : []), ...complete.slice(0, this.#keepResults), ...leased]);
      let resultsDeleted = 0;
      for (const r of this.#db.prepare('SELECT id FROM results').all() as Array<{ id: number }>) {
        if (retained.has(num(r.id))) continue;
        this.#db.prepare('DELETE FROM results WHERE id = ?').run(r.id);
        resultsDeleted += 1;
      }
      // Listings no result references any more.
      this.#db.exec('DELETE FROM listing_entries WHERE listing_id NOT IN (SELECT listing_id FROM results)');
      this.#db.exec('DELETE FROM listings WHERE id NOT IN (SELECT listing_id FROM results)');
      // Unreferenced objects, least recently used first, until under the bound.
      let total = this.storedBytes();
      const victims: string[] = [];
      if (total > this.#maxCacheBytes) {
        const candidates = this.#db.prepare('SELECT oid, size FROM objects WHERE oid NOT IN (SELECT oid FROM listing_entries) ORDER BY last_used ASC').all() as Array<{ oid: string; size: number }>;
        for (const c of candidates) {
          if (total <= this.#maxCacheBytes) break;
          this.#db.prepare('DELETE FROM objects WHERE oid = ?').run(c.oid);
          victims.push(c.oid);
          total -= num(c.size);
        }
      }
      return { resultsDeleted, victims, total };
    });
    // Rows are gone (committed) before the files: a crash in between leaves orphans, which recovery handles.
    for (const oid of plan.victims) await rm(this.objectPath(oid), { force: true });
    return { resultsDeleted: plan.resultsDeleted, objectsDeleted: plan.victims.length, bytes: plan.total, overLimit: plan.total > this.#maxCacheBytes };
  }
}

/**
 * Removes the cache directories of OTHER bindings of a source (a binding
 * change) once nothing leases them and either the current binding has a
 * complete result or they are older than `orphanDays`.
 */
export function sweepBindings(root: string, keep: string, currentComplete: boolean, orphanDays: number, now = Date.now()): string[] {
  const removed: string[] = [];
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return removed;
  }
  for (const name of names) {
    if (name === keep || !/^[0-9a-f]{16}$/.test(name)) continue;
    const dir = path.join(root, name);
    let leased = false;
    try {
      const db = new DatabaseSync(path.join(dir, 'cache.db'));
      try {
        db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
        const rows = db.prepare('SELECT id, pid, host, expires_ms FROM leases').all() as Array<{ id: string; pid: number; host: string; expires_ms: number }>;
        leased = rows.some((r) => num(r.expires_ms) > now && (r.host !== HOST_NAME || (num(r.pid) === process.pid ? HELD.has(r.id) : pidAlive(num(r.pid)))));
      } finally {
        db.close();
      }
    } catch {
      leased = false;
    }
    if (leased) continue;
    const age = now - (statOrNull(path.join(dir, 'cache.db')) ? statSync(path.join(dir, 'cache.db')).mtimeMs : 0);
    if (!currentComplete && age < orphanDays * 86_400_000) continue;
    rmSync(dir, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

export { AcquisitionError };
