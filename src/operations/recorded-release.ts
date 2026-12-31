// What the site's state database recorded about one site release: the source snapshots its operation was given, and the
// revisions its code was prepared from. Two rows read by their keys, the database opened read-only. A release another
// server made, or one older than the record, has none: that is "not recorded", never "no source".
import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

import { storedFacts } from '../publish/intent-facts.js';
import type { SiteReleaseRecord } from '../publish/records.js';
import type { SourceInputs } from './source-inputs.js';

export interface RecordedRelease {
  /** Null: not recorded here. */
  inputs: SourceInputs | null;
  /** Every recorded revision its code was prepared from; the same code may come from several. */
  codeRevisions: string[];
}

const TABLE = "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?";
const INTENT = 'SELECT intent FROM operations WHERE operation_id = ?';
const REVISIONS = 'SELECT source_revision FROM code_provenance WHERE code_release = ? ORDER BY recorded_at, rowid';

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const hasTable = (db: DatabaseSync, name: string): boolean => db.prepare(TABLE).get(name) !== undefined;

function inputsOf(db: DatabaseSync, operation: string): SourceInputs | null {
  if (!hasTable(db, 'operations')) return null;
  const row = db.prepare(INTENT).get(operation);
  const inputs = row === undefined ? null : storedFacts(row.intent)?.inputs;
  return isObject(inputs) ? (inputs as SourceInputs) : null;
}

function revisionsOf(db: DatabaseSync, code: string): string[] {
  if (!hasTable(db, 'code_provenance')) return [];
  return db
    .prepare(REVISIONS)
    .all(code)
    .map((row) => String(row.source_revision));
}

async function readRecorded(dbPath: string, { operation, code_release }: SiteReleaseRecord): Promise<RecordedRelease> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    return { inputs: inputsOf(db, operation.id), codeRevisions: revisionsOf(db, code_release) };
  } finally {
    db.close();
  }
}

/** The record itself may name the revision of its code too (a code release, a migration). */
export async function recordedRelease(dbPath: string, release: SiteReleaseRecord): Promise<RecordedRelease> {
  const recorded = existsSync(dbPath) ? await readRecorded(dbPath, release) : { inputs: null, codeRevisions: [] };
  const own = release.source_revision === undefined ? [] : [release.source_revision];
  return { ...recorded, codeRevisions: [...new Set([...own, ...recorded.codeRevisions])] };
}
