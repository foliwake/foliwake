// Reads the facts of the rule (rule.ts) out of a site's state database, one row at a time: a stored body can have
// megabytes, and what stays in memory of an operation is a few words. Nothing is written.
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';

import type { InvalidationRowState } from '../../publish/db.js';
import { deliverySchema } from '../../core/operations/schemas.js';
import { type JsonRecord, intentSaving, isRecord, syncSaving } from './removable-lists.js';
import { type Blocker, type OperationFact, shown } from './rule.js';
import { type StateTables, missingEvidence, readStateTables } from './state-tables.js';

type Row = Record<string, SQLOutputValue>;

/** Bytes of the large columns, whole: what goes and what stays. */
export interface StoredBytes {
  results: number;
  intents: number;
  purgeLists: number;
  branchOperations: number;
}

export interface StateScan {
  facts: OperationFact[];
  waiting: Set<string>;
  /** What could not be read, or not be proven. */
  blockers: Blocker[];
  stored: StoredBytes;
  /** The database, and the pages inside it that are free for new rows. */
  database: { bytes: number; reusableBytes: number };
}

interface Reading {
  db: DatabaseSync;
  tables: StateTables;
  scan: StateScan;
}

/** Why one row cannot be used. */
class RowProblem extends Error {}
class OtherSite extends RowProblem {}

function parsed(text: SQLOutputValue | undefined, column: string): unknown {
  if (text === null) return null;
  try {
    if (typeof text === 'string') return JSON.parse(text);
  } catch {
    // Said below, without the words of the parser: they quote the record.
  }
  throw new RowProblem(`its record cannot be read (${column})`);
}

function timeOf(value: SQLOutputValue | undefined, column: string): number {
  const at = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(at)) throw new RowProblem(`its time cannot be read (${column})`);
  return at;
}

function releaseOf({ channel, target }: JsonRecord): OperationFact['release'] {
  if (!isRecord(target) || (channel !== 'live' && channel !== 'preview')) return null;
  const { generation } = target;
  return typeof generation === 'number' && Number.isSafeInteger(generation) ? { channel, generation } : null;
}

/** Adds the fact of each row; a row that cannot be used is a blocker with its reason. */
function collect({ db, scan }: Reading, sql: string, factOf: (row: Row) => OperationFact): void {
  for (const row of db.prepare(sql).iterate() as Iterable<Row>) {
    try {
      scan.facts.push(factOf(row));
    } catch (error) {
      if (!(error instanceof RowProblem)) throw error;
      const reason = error instanceof OtherSite ? 'other-site' : 'unreadable';
      scan.blockers.push({ reason, operation: String(row.id), detail: error.message });
    }
  }
}

const PUBLISHER_ROWS = 'SELECT operation_id AS id, kind, state, updated_at, intent FROM operations';

function publisherFact(row: Row): OperationFact {
  const intent = parsed(row.intent, 'intent');
  if (!isRecord(intent)) throw new RowProblem('its record cannot be read (intent)');
  return {
    table: 'operations',
    id: String(row.id),
    kind: String(row.kind),
    state: String(row.state),
    at: timeOf(row.updated_at, 'updated_at'),
    release: releaseOf(intent),
    saved: intentSaving(String(row.intent), intent),
  };
}

const BRANCH_ROWS =
  'SELECT operation_id AS id, kind, state, updated_at, json_valid(intent) AS ok FROM branch_operations';

function branchFact(row: Row): OperationFact {
  if (row.ok !== 1) throw new RowProblem('its record cannot be read (intent)');
  const { id, kind, state } = row;
  const at = timeOf(row.updated_at, 'updated_at');
  const nothing = { release: null, saved: 0 };
  return { table: 'branch_operations', id: String(id), kind: String(kind), state: String(state), at, ...nothing };
}

// Only the result of a sync has lists; the other JSON columns are checked where they are, not handed over.
const CHECKED_COLUMNS = ['steps', 'warnings', 'error', 'input'].map((name) => `json_valid(COALESCE(${name}, 'null'))`);
const CORE_ROWS = `
  SELECT id, kind, site, state, finished_at, delivery,
         CASE WHEN kind = 'sync' THEN result END AS result,
         CASE WHEN kind = 'sync' THEN 1 ELSE json_valid(COALESCE(result, 'null')) END
           AND ${CHECKED_COLUMNS.join(' AND ')} AS ok
  FROM core_operations`;

const UNFINISHED: ReadonlySet<unknown> = new Set(['queued', 'running', 'unknown']);

function isDeliveryPending(row: Row): boolean {
  const value = parsed(row.delivery, 'delivery');
  if (value === null) return false;
  const delivery = deliverySchema.safeParse(value);
  if (!delivery.success) throw new RowProblem('its record cannot be read (delivery)');
  return delivery.data.state === 'pending';
}

function savedBySync(row: Row): number {
  const result = parsed(row.result, 'result');
  if (result === null) return 0;
  const saved = syncSaving(String(row.result), result);
  if (saved === null) throw new RowProblem('its record cannot be read (result)');
  return saved;
}

/** The fact of a row of core. An open one has no end yet: the rule stops at its state, not at its time. */
function coreFact(row: Row, site: string, waiting: Set<string>): OperationFact {
  if (row.site !== site) throw new OtherSite(`it belongs to the site ${shown(row.site)}`);
  if (row.ok !== 1) throw new RowProblem('its record cannot be read');
  const id = String(row.id);
  if (isDeliveryPending(row)) waiting.add(id);
  return {
    table: 'core_operations',
    id,
    kind: String(row.kind),
    state: String(row.state),
    at: UNFINISHED.has(row.state) ? 0 : timeOf(row.finished_at, 'finished_at'),
    release: null,
    saved: savedBySync(row),
  };
}

function readCore(reading: Reading, site: string): void {
  const { db, tables, scan } = reading;
  if (!tables.isUsable('core_operations')) return;
  const pending = new Set<string>();
  collect(reading, CORE_ROWS, (row) => coreFact(row, site, pending));
  for (const id of pending) scan.waiting.add(id);
  if (pending.size === 0) return;
  if (!tables.isUsable('core_operation_links')) {
    const detail = 'cache refreshes are pending, and the table core_operation_links does not say of which publications';
    scan.blockers.push(missingEvidence(detail));
    return;
  }
  const links = db.prepare("SELECT operation_id, ref FROM core_operation_links WHERE kind = 'intent'");
  for (const link of links.iterate()) {
    if (pending.has(String(link.operation_id))) scan.waiting.add(String(link.ref));
  }
}

const REFRESH_STATES: Record<InvalidationRowState, 'pending' | 'settled'> = {
  pending: 'pending',
  acked: 'settled',
  skipped: 'settled',
  not_required: 'settled',
};
const SETTLED_REFRESHES = Object.entries(REFRESH_STATES).flatMap(([state, is]) => (is === 'settled' ? [state] : []));
const OPEN_REFRESHES = `
  SELECT DISTINCT operation_id, state FROM invalidations
  WHERE state NOT IN (${SETTLED_REFRESHES.map(() => '?').join(', ')})`;

function readRefreshes({ db, tables, scan }: Reading): void {
  if (!tables.isUsable('invalidations')) {
    const detail = 'the table invalidations, with the pending cache refreshes, cannot be used';
    scan.blockers.push(missingEvidence(detail));
    return;
  }
  for (const row of db.prepare(OPEN_REFRESHES).iterate(...SETTLED_REFRESHES)) {
    const operation = String(row.operation_id);
    scan.waiting.add(operation);
    if (row.state === 'pending') continue;
    const detail = `the state ${shown(row.state)} of a cache refresh is not known to this version`;
    scan.blockers.push({ reason: 'unknown-state', operation, detail });
  }
}

function readPublisher(reading: Reading): void {
  const { db, tables } = reading;
  if (!tables.isUsable('operations')) return;
  collect(reading, PUBLISHER_ROWS, publisherFact);
  const hasRows = db.prepare('SELECT 1 FROM operations LIMIT 1').get() !== undefined;
  if (hasRows) readRefreshes(reading);
}

function storedBytes(db: DatabaseSync, tables: StateTables): StoredBytes {
  const sum = (table: string, column: string): number => {
    if (!tables.hasColumn(table, column)) return 0;
    return Number(db.prepare(`SELECT COALESCE(SUM(octet_length(${column})), 0) AS bytes FROM ${table}`).get()?.bytes);
  };
  return {
    results: sum('core_operations', 'result'),
    intents: sum('operations', 'intent'),
    purgeLists: sum('purge_log', 'urls') + sum('invalidations', 'urls'),
    branchOperations: sum('branch_operations', 'intent'),
  };
}

function databaseBytes(db: DatabaseSync): StateScan['database'] {
  const pragma = (name: string): number => Number(db.prepare(`PRAGMA ${name}`).get()?.[name]);
  const pageSize = pragma('page_size');
  return { bytes: pragma('page_count') * pageSize, reusableBytes: pragma('freelist_count') * pageSize };
}

function read(db: DatabaseSync, site: string): StateScan {
  const tables = readStateTables(db);
  const scan: StateScan = {
    facts: [],
    waiting: new Set(),
    blockers: [...tables.blockers],
    stored: storedBytes(db, tables),
    database: databaseBytes(db),
  };
  const reading = { db, tables, scan };
  readCore(reading, site);
  readPublisher(reading);
  if (tables.isUsable('branch_operations')) collect(reading, BRANCH_ROWS, branchFact);
  return scan;
}

/** The facts of the site, all of one moment of the database: the reads are one transaction. */
export function scanState(db: DatabaseSync, site: string): StateScan {
  db.exec('BEGIN');
  try {
    return read(db, site);
  } finally {
    db.exec('ROLLBACK');
  }
}
