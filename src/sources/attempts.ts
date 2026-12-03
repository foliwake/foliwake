// Sync attempts: one row per accepted job in `source_attempts`, its
// outcome, and whether its process is still running. Every write is under the
// state lease of the caller.
import os from 'node:os';
import type { DatabaseSync } from 'node:sqlite';

import { type Digest } from '../shared/canonical.js';
import { inTransaction } from '../shared/sqlite-transaction.js';
import { processAlive, processStart } from '../shared/state-lock.js';
import { type SnapshotId, isSnapshotId } from './snapshots.js';
import { openStateReadOnly } from './state-db.js';
import { bindKey } from './identity.js';
import type { SourceDiagnostic } from './plugin-api.js';

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNullableString = (value: unknown): value is string | null => value === null || typeof value === 'string';
const integer = (value: unknown): number | null => (typeof value === 'number' ? value : typeof value === 'bigint' ? Number(value) : null);

export type AttemptStatus = 'running' | 'selected' | 'unchanged' | 'rejected' | 'failed' | 'cancelled' | 'not-selected';

export const ATTEMPTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS source_attempts (
  site TEXT NOT NULL,
  source TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('running', 'selected', 'unchanged', 'rejected', 'failed', 'cancelled', 'not-selected')),
  code TEXT,
  snapshot TEXT,
  config_digest TEXT NOT NULL,
  revision TEXT,
  binding TEXT,
  items INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  warnings INTEGER NOT NULL DEFAULT 0,
  failed_items TEXT NOT NULL DEFAULT '[]',
  diagnostics TEXT NOT NULL DEFAULT '[]',
  truncated INTEGER NOT NULL DEFAULT 0,
  pid INTEGER NOT NULL,
  host TEXT NOT NULL,
  proc_start INTEGER,
  PRIMARY KEY (site, source, sequence)
);
`;

/** One failed item of an attempt (redacted, at most 1000 per attempt). */
export interface FailedItem {
  native_id: string;
  page_id: string | null;
  code: string;
}

/** The items with an error among a rejected attempt's diagnostics: the first error code of each, with its page id when bound. */
export function failedItemsOf(diagnostics: readonly SourceDiagnostic[], pageIds: ReadonlyMap<string, string>, source: string): FailedItem[] {
  const out = new Map<string, FailedItem>();
  for (const d of diagnostics) {
    if (d.severity !== 'error' || d.nativeId === null || out.has(d.nativeId)) continue;
    out.set(d.nativeId, { native_id: d.nativeId, page_id: pageIds.get(bindKey(source, d.nativeId)) ?? null, code: d.code });
  }
  return [...out.values()];
}

export interface AttemptRow {
  site: string;
  source: string;
  sequence: number;
  started_at: string;
  finished_at: string | null;
  status: AttemptStatus;
  code: string | null;
  snapshot: SnapshotId | null;
  config_digest: string;
  revision: string | null;
  binding: string | null;
  items: number;
  errors: number;
  warnings: number;
  failed_items: FailedItem[];
  /** Redacted diagnostics, at most 1000. */
  diagnostics: unknown[];
  /** True when failed items or diagnostics were cut at 1000: the attempt then counts as a whole-source failure. */
  truncated: boolean;
  /** The process that runs/ran it: `this-host`, or `foreign-host` (a `running` row there cannot be checked). */
  runner: 'this-host' | 'foreign-host';
}

const STATUSES: readonly AttemptStatus[] = ['running', 'selected', 'unchanged', 'rejected', 'failed', 'cancelled', 'not-selected'];
const isStatus = (value: unknown): value is AttemptStatus => STATUSES.some((s) => s === value);
// Attempts this process is running right now (by site/source/sequence).
const RUNNING = new Set<string>();
const OWN_START = Math.round((Date.now() - process.uptime() * 1000) / 1000) * 1000;
const runningKey = (site: string, source: string, sequence: number): string => `${site}\0${source}\0${sequence}`;

function parseList(text: unknown): unknown[] {
  if (typeof text !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function toAttempt(value: unknown): AttemptRow {
  const sequence = isRecord(value) ? integer(value.sequence) : null;
  if (!isRecord(value) || sequence === null || typeof value.site !== 'string' || typeof value.source !== 'string' || typeof value.started_at !== 'string' || !isStatus(value.status) || typeof value.config_digest !== 'string') {
    throw new Error('source_attempts row is malformed');
  }
  const failed: FailedItem[] = [];
  for (const item of parseList(value.failed_items)) {
    if (isRecord(item) && typeof item.native_id === 'string' && isNullableString(item.page_id) && typeof item.code === 'string') failed.push({ native_id: item.native_id, page_id: item.page_id, code: item.code });
  }
  return {
    site: value.site,
    source: value.source,
    sequence,
    started_at: value.started_at,
    finished_at: typeof value.finished_at === 'string' ? value.finished_at : null,
    status: value.status,
    code: typeof value.code === 'string' ? value.code : null,
    snapshot: isSnapshotId(value.snapshot) ? value.snapshot : null,
    config_digest: value.config_digest,
    revision: typeof value.revision === 'string' ? value.revision : null,
    binding: typeof value.binding === 'string' ? value.binding : null,
    items: integer(value.items) ?? 0,
    errors: integer(value.errors) ?? 0,
    warnings: integer(value.warnings) ?? 0,
    failed_items: failed,
    diagnostics: parseList(value.diagnostics),
    truncated: integer(value.truncated) === 1,
    runner: value.host === os.hostname() ? 'this-host' : 'foreign-host',
  };
}

// A `running` row whose process is gone (crash, kill) is interrupted.
export function runnerGone(row: Record<string, unknown>, site: string, source: string, sequence: number): boolean {
  const pid = integer(row.pid);
  if (pid === null || row.host !== os.hostname()) return false; // another host cannot be checked
  if (pid === process.pid) return !RUNNING.has(runningKey(site, source, sequence));
  if (!processAlive(pid)) return true;
  const recorded = integer(row.proc_start);
  const started = recorded === null ? null : processStart(pid);
  return recorded !== null && started !== null && Math.abs(started - recorded) > 2000;
}

/**
 * Accepts a job (under the lease): marks interrupted `running` rows of this
 * source `failed` (SOURCE_SYNC_INTERRUPTED), allocates the next sequence and
 * inserts the new row as `running`.
 */
export function beginAttempt(db: DatabaseSync, { site, source, configDigest, now, link }: { site: string; source: string; configDigest: Digest; now: () => Date; link?: ((db: DatabaseSync, sequence: number) => void) | undefined }): number {
  db.exec(ATTEMPTS_SCHEMA);
  const columns = db.prepare('PRAGMA table_info(source_attempts)').all().map((c) => (isRecord(c) ? c.name : null));
  if (!columns.includes('truncated')) db.exec('ALTER TABLE source_attempts ADD COLUMN truncated INTEGER NOT NULL DEFAULT 0');
  const at = now().toISOString();
  for (const row of db.prepare("SELECT sequence, pid, host, proc_start FROM source_attempts WHERE site = ? AND source = ? AND status = 'running'").all(site, source)) {
    if (!isRecord(row)) continue;
    const sequence = integer(row.sequence);
    if (sequence !== null && runnerGone(row, site, source, sequence)) {
      db.prepare("UPDATE source_attempts SET status = 'failed', code = 'SOURCE_SYNC_INTERRUPTED', finished_at = ? WHERE site = ? AND source = ? AND sequence = ?").run(at, site, source, sequence);
    }
  }
  const max: unknown = db.prepare('SELECT MAX(sequence) AS last FROM source_attempts WHERE site = ? AND source = ?').get(site, source);
  const last = isRecord(max) ? (integer(max.last) ?? 0) : 0;
  const sequence = last + 1;
  // `link` (core's operation link) in the same transaction: the attempt and its link exist together, a throw refuses both.
  inTransaction(db, () => {
    db.prepare('INSERT INTO source_attempts (site, source, sequence, started_at, status, config_digest, pid, host, proc_start) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(site, source, sequence, at, 'running', configDigest, process.pid, os.hostname(), OWN_START);
    link?.(db, sequence);
  });
  RUNNING.add(runningKey(site, source, sequence));
  return sequence;
}

export const MAX_STORED_ITEMS = 1000;

/** Records an attempt's outcome (under the lease). More than 1000 failed items or diagnostics are cut and the row is marked truncated. */
export function finishAttempt(db: DatabaseSync, { site, source, sequence, now, ...fields }: { site: string; source: string; sequence: number; now: () => Date; status: Exclude<AttemptStatus, 'running'>; code: string | null; snapshot: SnapshotId | null; revision: string | null; binding: string | null; items: number; errors: number; warnings: number; failedItems: FailedItem[]; diagnostics: unknown[] }): void {
  db.exec(ATTEMPTS_SCHEMA);
  const columns = db.prepare('PRAGMA table_info(source_attempts)').all().map((c) => (isRecord(c) ? c.name : null));
  if (!columns.includes('truncated')) db.exec('ALTER TABLE source_attempts ADD COLUMN truncated INTEGER NOT NULL DEFAULT 0');
  const truncated = fields.failedItems.length > MAX_STORED_ITEMS || fields.diagnostics.length > MAX_STORED_ITEMS;
  db.prepare('UPDATE source_attempts SET finished_at = ?, status = ?, code = ?, snapshot = ?, revision = ?, binding = ?, items = ?, errors = ?, warnings = ?, failed_items = ?, diagnostics = ?, truncated = ? WHERE site = ? AND source = ? AND sequence = ?').run(
    now().toISOString(),
    fields.status,
    fields.code,
    fields.snapshot,
    fields.revision,
    fields.binding,
    fields.items,
    fields.errors,
    fields.warnings,
    JSON.stringify(fields.failedItems.slice(0, MAX_STORED_ITEMS)),
    JSON.stringify(fields.diagnostics.slice(0, MAX_STORED_ITEMS)),
    truncated ? 1 : 0,
    site,
    source,
    sequence,
  );
  RUNNING.delete(runningKey(site, source, sequence));
}

/** The latest attempts of every source of a site (read-only; [] before the first sync). */
export async function readLatestAttempts(dbPath: string, site: string): Promise<Map<string, { latest: AttemptRow; latestFinished: AttemptRow | null }>> {
  const out = new Map<string, { latest: AttemptRow; latestFinished: AttemptRow | null }>();
  // Read-only, with a bounded busy timeout: never creates, migrates or writes the database.
  const db = await openStateReadOnly(dbPath);
  if (!db) return out;
  try {
    if (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'source_attempts'").get() === undefined) return out;
    for (const value of db.prepare('SELECT * FROM source_attempts WHERE site = ? ORDER BY source, sequence').all(site)) {
      const row = toAttempt(value);
      const entry = out.get(row.source);
      const latestFinished = row.status === 'running' ? (entry?.latestFinished ?? null) : row;
      out.set(row.source, { latest: row, latestFinished });
    }
    return out;
  } finally {
    db.close();
  }
}

/** Sequences of this source's attempts still `running` (under the lease, after beginAttempt()). */
export function runningAttempts(db: DatabaseSync, site: string, source: string): Set<number> {
  const out = new Set<number>();
  for (const row of db.prepare("SELECT sequence FROM source_attempts WHERE site = ? AND source = ? AND status = 'running'").all(site, source)) {
    const n = isRecord(row) ? integer(row.sequence) : null;
    if (n !== null) out.add(n);
  }
  return out;
}
