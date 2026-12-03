// Objects of the acquisition cache (cache.ts): blob files and rows, temp downloads, eviction and crash recovery.
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

import { fail } from './errors.js';
import { SHA1_HEX, blobHasher, blobOid, isLfsPointer } from './githash.js';
import type { Lease, TempObject } from './cache-schema.js';
import { type CacheCore, alive, liveLeases, num } from './cache-leases.js';

/** Crash recovery (call while holding the acquire lease). */
export function recover(c: CacheCore): { orphansAdopted: number; orphansRemoved: number; rowsDropped: number } {
  const out = { orphansAdopted: 0, orphansRemoved: 0, rowsDropped: 0 };
  // 1. dead leases and their temp folders
  const live = new Set(
    c.tx(() => {
      const all = c.db.prepare('SELECT id, kind, result_id, pid, host, expires_ms FROM leases').all() as Array<{
        id: string;
        kind: string;
        result_id: number | null;
        pid: number;
        host: string;
        expires_ms: number;
      }>;
      for (const r of all) if (!alive(c, r)) c.db.prepare('DELETE FROM leases WHERE id = ?').run(r.id);
      return all.filter((r) => alive(c, r)).map((r) => r.id);
    }),
  );
  for (const name of readdirSync(path.join(c.dir, 'tmp')))
    if (!live.has(name)) rmSync(path.join(c.dir, 'tmp', name), { recursive: true, force: true });
  // 2. orphan object files: verify and adopt, else delete
  const known = new Set((c.db.prepare('SELECT oid FROM objects').all() as Array<{ oid: string }>).map((r) => r.oid));
  for (const prefix of readdirSync(path.join(c.dir, 'objects'))) {
    const sub = path.join(c.dir, 'objects', prefix);
    for (const name of readdirSync(sub)) {
      if (known.has(name)) continue;
      const file = path.join(sub, name);
      let adopted = false;
      if (SHA1_HEX.test(name) && name.startsWith(prefix)) {
        try {
          const bytes = readFileSyncBounded(file);
          if (bytes !== null && blobOid(bytes) === name) {
            c.tx(() =>
              c.db
                .prepare('INSERT OR IGNORE INTO objects (oid, size, lfs, last_used) VALUES (?, ?, ?, ?)')
                .run(name, bytes.byteLength, isLfsPointer(bytes) ? 1 : 0, c.now()),
            );
            adopted = true;
          }
        } catch {
          adopted = false;
        }
      }
      if (adopted) out.orphansAdopted += 1;
      else {
        rmSync(file, { force: true });
        out.orphansRemoved += 1;
      }
    }
  }
  // 3. rows whose file is gone (or has another size): dropped, their results broken
  const rows = c.db.prepare('SELECT oid, size FROM objects').all() as Array<{ oid: string; size: number }>;
  for (const r of rows) {
    const st = statOrNull(objectPath(c, r.oid));
    if (st !== null && st.size === num(r.size)) continue;
    evictRow(c, r.oid);
    rmSync(objectPath(c, r.oid), { force: true });
    out.rowsDropped += 1;
  }
  // 4. results that are not complete (only broken ones can exist) and not leased
  c.tx(() => {
    const leased = new Set(
      liveLeases(c)
        .map((l) => l.result_id)
        .filter((v) => v !== null),
    );
    for (const r of c.db.prepare("SELECT id FROM results WHERE state != 'complete'").all() as Array<{ id: number }>)
      if (!leased.has(num(r.id))) c.db.prepare('DELETE FROM results WHERE id = ?').run(r.id);
  });
  return out;
}

export function objectPath(c: CacheCore, oid: string): string {
  return path.join(c.dir, 'objects', oid.slice(0, 2), oid);
}

/** Present and complete: the row exists and the file has the recorded size. */
export function hasObject(c: CacheCore, oid: string): boolean {
  const row = c.db.prepare('SELECT size FROM objects WHERE oid = ?').get(oid) as { size: number } | undefined;
  if (!row) return false;
  const st = statOrNull(objectPath(c, oid));
  return st !== null && st.size === num(row.size);
}

export function objectInfo(c: CacheCore, oid: string): { size: number; lfs: boolean } | null {
  const row = c.db.prepare('SELECT size, lfs FROM objects WHERE oid = ?').get(oid) as
    { size: number; lfs: number } | undefined;
  return row ? { size: num(row.size), lfs: num(row.lfs) === 1 } : null;
}

/**
 * A temp object of the acquire lease. `size`: the listed size (null:
 * unknown, GitLab). `counter`: the lease's temp-byte accounting (its own
 * limit, GAQ-7); `maxBytes`: the per-blob cap.
 */
export function tempObject(
  c: CacheCore,
  lease: Lease,
  size: number | null,
  counter: { bytes: number; max: number },
  maxBytes: number,
): TempObject {
  const file = path.join(c.dir, 'tmp', lease.id, String((c.tempCounter += 1)));
  const fd = openSync(file, 'wx', 0o600);
  const hasher = size !== null ? blobHasher(size) : null;
  const head: Buffer[] = [];
  let headBytes = 0;
  let written = 0;
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    closeSync(fd);
  };
  const abort = (): void => {
    close();
    counter.bytes -= written;
    written = 0;
    rmSync(file, { force: true });
  };
  return {
    get bytes() {
      return written;
    },
    write: (chunk: Uint8Array): void => {
      if (closed) throw fail('SOURCE_UNAVAILABLE', 'a download was written after it ended', { retryable: true });
      if (size !== null && written + chunk.byteLength > size)
        throw fail('SOURCE_UNAVAILABLE', 'a downloaded object is larger than listed', { retryable: true });
      if (written + chunk.byteLength > maxBytes)
        throw fail('SOURCE_LIMIT_EXCEEDED', `a file is larger than the per-file cap of ${maxBytes} bytes`, {
          retryable: false,
        });
      if (counter.bytes + chunk.byteLength > counter.max)
        throw fail(
          'SOURCE_LIMIT_EXCEEDED',
          `temporary downloads exceed the job's disk budget of ${counter.max} bytes`,
          { retryable: false },
        );
      let at = 0;
      while (at < chunk.byteLength) at += writeSync(fd, chunk, at, chunk.byteLength - at);
      hasher?.update(chunk);
      if (headBytes < 1024) {
        head.push(Buffer.from(chunk.subarray(0, 1024 - headBytes)));
        headBytes += Math.min(chunk.byteLength, 1024 - headBytes);
      }
      written += chunk.byteLength;
      counter.bytes += chunk.byteLength;
    },
    finish: (oid: string): Promise<boolean> =>
      finishTemp(c, { fd, file, size, hasher, head, counter, written, close, abort }, oid),
    abort,
  };
}

// The end of a temp download (TempObject.finish): checks the hash, stores the object, records its row.
async function finishTemp(
  c: CacheCore,
  {
    fd,
    file,
    size,
    hasher,
    head,
    counter,
    written,
    close,
    abort,
  }: {
    fd: number;
    file: string;
    size: number | null;
    hasher: ReturnType<typeof blobHasher> | null;
    head: Buffer[];
    counter: { bytes: number; max: number };
    written: number;
    close: () => void;
    abort: () => void;
  },
  oid: string,
): Promise<boolean> {
  fsyncSync(fd);
  close();
  let actual: string;
  if (hasher !== null) actual = written === size ? hasher.digest('hex') : '';
  else actual = blobOid(await readFile(file)); // size unknown up front: hash what was written
  if (actual !== oid) {
    abort();
    return false;
  }
  const target = objectPath(c, oid);
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  if (existsSync(target) && statOrNull(target)?.size === written) await unlink(file);
  else await rename(file, target);
  counter.bytes -= written;
  const lfs = isLfsPointer(Buffer.concat(head));
  c.tx(() =>
    c.db
      .prepare(
        'INSERT INTO objects (oid, size, lfs, last_used) VALUES (?, ?, ?, ?) ON CONFLICT (oid) DO UPDATE SET size = excluded.size, lfs = excluded.lfs, last_used = excluded.last_used',
      )
      .run(oid, written, lfs ? 1 : 0, c.now()),
  );
  return true;
}

/**
 * The stored bytes of `oid`, re-hashed. A missing or corrupt object is
 * evicted (row and file; results referencing it are marked broken) and
 * SOURCE_UNAVAILABLE (retryable) is thrown.
 */
export async function readObject(c: CacheCore, oid: string): Promise<Uint8Array> {
  let bytes: Buffer;
  try {
    bytes = await readFile(objectPath(c, oid));
  } catch {
    evict(c, oid);
    throw fail('SOURCE_UNAVAILABLE', 'a stored repository object is missing; the next sync downloads it again', {
      retryable: true,
    });
  }
  if (blobOid(bytes) !== oid) {
    evict(c, oid);
    throw fail(
      'SOURCE_UNAVAILABLE',
      'a stored repository object is corrupt; it was evicted and the next sync downloads it again',
      { retryable: true },
    );
  }
  try {
    c.db.prepare('UPDATE objects SET last_used = ? WHERE oid = ?').run(c.now(), oid);
  } catch {
    // last_used is advisory
  }
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function evictRow(c: CacheCore, oid: string): void {
  c.tx(() => {
    c.db.prepare('DELETE FROM objects WHERE oid = ?').run(oid);
    c.db
      .prepare(
        "UPDATE results SET state = 'broken' WHERE listing_id IN (SELECT DISTINCT listing_id FROM listing_entries WHERE oid = ?)",
      )
      .run(oid);
  });
}

export function evict(c: CacheCore, oid: string): void {
  evictRow(c, oid);
  rmSync(objectPath(c, oid), { force: true });
}

/** A blob found larger than the per-blob cap while downloading (GitLab lists no sizes): never stored. */
export function markOversize(c: CacheCore, oid: string, size: number): void {
  c.tx(() =>
    c.db
      .prepare(
        'INSERT INTO oversize (oid, size) VALUES (?, ?) ON CONFLICT (oid) DO UPDATE SET size = MAX(size, excluded.size)',
      )
      .run(oid, size),
  );
}

/** The known (lower bound of the) size of an oversize blob, or null. */
export function oversize(c: CacheCore, oid: string): number | null {
  const row = c.db.prepare('SELECT size FROM oversize WHERE oid = ?').get(oid) as { size: number } | undefined;
  return row ? num(row.size) : null;
}

export function statOrNull(file: string): { size: number } | null {
  try {
    const st = statSync(file);
    return st.isFile() ? { size: st.size } : null;
  } catch {
    return null;
  }
}

// A whole file when it is at most 64 MiB (recovery of orphans), else null.
export function readFileSyncBounded(file: string): Buffer | null {
  const st = statSync(file);
  if (!st.isFile() || st.size > 64 * 1024 * 1024) return null;
  const fd = openSync(file, 'r');
  try {
    const out = Buffer.alloc(st.size);
    let at = 0;
    while (at < st.size) {
      const n = readSyncChunk(fd, out, at);
      if (n === 0) break;
      at += n;
    }
    return at === st.size ? out : null;
  } finally {
    closeSync(fd);
  }
}

export function readSyncChunk(fd: number, buf: Buffer, at: number): number {
  return readSync(fd, buf, at, buf.byteLength - at, at);
}
