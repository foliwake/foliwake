// Reads the facts of the rule (rule.ts) out of a site's state database, one row at a time: a stored body can have
// megabytes, and what stays in memory of an operation is a few words. Nothing is written.
//
// A cleaning asks for the facts again in each of its transactions, while others wait. So a row that is as it was the
// last time (KnownRows) gives its fact without its body being read.
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';

import { rollBack } from '../../shared/sqlite-transaction.js';
import { deliverySchema } from '../../core/operations/schemas.js';
import type { LinkKind } from '../../core/operations/table.js';
import type { InvalidationRowState } from '../../publish/db.js';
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

export interface StateFacts {
  facts: OperationFact[];
  waiting: Set<string>;
  /** What could not be read, or not be proven. */
  blockers: Blocker[];
}

export interface StateScan extends StateFacts {
  stored: StoredBytes;
  /** The database, and the pages inside it that are free for new rows. */
  database: { bytes: number; reusableBytes: number };
}

/** Whose state it is. An adopted installation's older publications carry the name that the site had before. */
export interface ScannedSite {
  id: string;
  mayHaveOtherNames: boolean;
}

interface KnownRow {
  /** Its columns but for the body, and the length of that. */
  signature: string;
  fact: OperationFact;
  isDeliveryPending: boolean;
}

/** The rows as one connection read them before, by table and ID. */
export type KnownRows = Map<string, KnownRow>;

interface Reading {
  db: DatabaseSync;
  site: ScannedSite;
  tables: StateTables;
  scan: StateFacts;
  known: KnownRows;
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

const RELEASE_ID = /^sr_[0-9a-f]{32}$/;

/** Null also when the target is not whole: a generation without its release proves nothing. */
function releaseOf({ channel, target }: JsonRecord): OperationFact['release'] {
  if (!isRecord(target) || (channel !== 'live' && channel !== 'preview')) return null;
  const { generation, site_release: release } = target;
  if (typeof release !== 'string' || !RELEASE_ID.test(release)) return null;
  return typeof generation === 'number' && Number.isSafeInteger(generation) ? { channel, generation } : null;
}

type ReadRow = Omit<KnownRow, 'signature'>;

/** The fact of a row as it was read before, or read now. `signature` is null for the rows that are always read. */
function readRow({ known }: Reading, row: Row, table: string, read: (row: Row) => ReadRow): ReadRow {
  const { id, signature } = row;
  if (typeof signature !== 'string') return read(row);
  const key = `${table} ${id}`;
  const earlier = known.get(key);
  if (earlier?.signature === signature) return earlier;
  const found = { ...read(row), signature };
  known.set(key, found);
  return found;
}

/** Adds the fact of each row; a row that cannot be used is a blocker with its reason. */
function collect(reading: Reading, table: string, sql: string, read: (row: Row) => ReadRow): void {
  const { db, scan } = reading;
  for (const row of db.prepare(sql).iterate() as Iterable<Row>) {
    try {
      const { fact, isDeliveryPending } = readRow(reading, row, table, read);
      scan.facts.push(fact);
      if (isDeliveryPending) scan.waiting.add(fact.id);
    } catch (error) {
      if (!(error instanceof RowProblem)) throw error;
      const reason = error instanceof OtherSite ? 'other-site' : 'unreadable';
      scan.blockers.push({ reason, operation: String(row.id), detail: error.message });
    }
  }
}

/** SQL: 1 when the row with this ID and signature is known, so that SQLite does not hand its body over. */
const KNOWN_ROW = 'is_known_row';

function defineKnownRow({ db, known }: Reading): void {
  const isKnown = (table: SQLOutputValue, id: SQLOutputValue, signature: SQLOutputValue) =>
    known.get(`${table} ${id}`)?.signature === signature ? 1 : 0;
  db.function(KNOWN_ROW, { deterministic: false }, isKnown);
}

/** The mark of a row whose lists are gone; NULL in a table from before the column. */
const markIn = (tables: StateTables, table: 'operations' | 'core_operations'): string =>
  tables.hasColumn(table, 'details_removed_at') ? 'details_removed_at' : 'NULL';

/** `body`, but only of a row that is not known. */
const bodyOf = (table: string, body: string): string =>
  `CASE WHEN ${KNOWN_ROW}('${table}', id, signature) THEN NULL ELSE ${body} END`;

const publisherRows = (tables: StateTables): string => `
  SELECT id, kind, state, updated_at, removed_at, signature, ${bodyOf('operations', 'intent')} AS intent
  FROM (
    SELECT operation_id AS id, kind, state, updated_at, ${markIn(tables, 'operations')} AS removed_at, intent,
           json_array(kind, state, updated_at, octet_length(intent), ${markIn(tables, 'operations')}) AS signature
    FROM operations)`;

function publisherRow(row: Row, { id: site, mayHaveOtherNames }: ScannedSite): ReadRow {
  const intent = parsed(row.intent, 'intent');
  if (!isRecord(intent)) throw new RowProblem('its record cannot be read (intent)');
  if (!mayHaveOtherNames && intent.site !== undefined && intent.site !== site) {
    throw new OtherSite(`it belongs to the site ${shown(intent.site)}`);
  }
  const text = String(row.intent);
  const fact: OperationFact = {
    table: 'operations',
    id: String(row.id),
    kind: String(row.kind),
    state: String(row.state),
    at: timeOf(row.updated_at, 'updated_at'),
    release: releaseOf(intent),
    size: Buffer.byteLength(text),
    saved: row.removed_at === null ? intentSaving(text, intent) : 0,
  };
  return { fact, isDeliveryPending: false };
}

const BRANCH_ROWS =
  'SELECT operation_id AS id, kind, state, updated_at, json_valid(intent) AS ok FROM branch_operations';

function branchRow(row: Row): ReadRow {
  if (row.ok !== 1) throw new RowProblem('its record cannot be read (intent)');
  const { id, kind, state } = row;
  const at = timeOf(row.updated_at, 'updated_at');
  const names = { id: String(id), kind: String(kind), state: String(state) };
  return {
    fact: { table: 'branch_operations', ...names, at, release: null, size: 0, saved: 0 },
    isDeliveryPending: false,
  };
}

// Only the result of a sync has lists; the other JSON columns are checked where they are, not handed over. They come
// before the end of an operation, so a row that has ended with the same outcome has the same ones.
const CHECKED_COLUMNS = ['steps', 'warnings', 'error', 'input'].map((name) => `json_valid(COALESCE(${name}, 'null'))`);
const CHECKED = `
  CASE WHEN kind = 'sync' THEN 1 ELSE json_valid(COALESCE(result, 'null')) END AND ${CHECKED_COLUMNS.join(' AND ')}`;
const coreRows = (tables: StateTables): string => `
  SELECT id, kind, site, state, finished_at, delivery, removed_at, signature,
         ${bodyOf('core_operations', "CASE WHEN kind = 'sync' THEN result END")} AS result,
         ${bodyOf('core_operations', CHECKED)} AS ok
  FROM (
    SELECT id, kind, site, state, finished_at, delivery, result, steps, warnings, error, input,
           ${markIn(tables, 'core_operations')} AS removed_at,
           json_array(kind, site, state, finished_at, delivery, octet_length(result),
             ${markIn(tables, 'core_operations')}) AS signature
    FROM core_operations)`;

const UNFINISHED: ReadonlySet<unknown> = new Set(['queued', 'running', 'unknown']);

function isPending(row: Row): boolean {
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
  return row.removed_at === null ? saved : 0;
}

/** The fact of a row of core. An open one has no end yet: the rule stops at its state, not at its time. */
function coreRow(row: Row, site: string): ReadRow {
  if (row.site !== site) throw new OtherSite(`it belongs to the site ${shown(row.site)}`);
  if (row.ok !== 1) throw new RowProblem('its record cannot be read');
  const fact: OperationFact = {
    table: 'core_operations',
    id: String(row.id),
    kind: String(row.kind),
    state: String(row.state),
    at: UNFINISHED.has(row.state) ? 0 : timeOf(row.finished_at, 'finished_at'),
    release: null,
    size: typeof row.result === 'string' ? Buffer.byteLength(row.result) : 0,
    saved: savedBySync(row),
  };
  return { fact, isDeliveryPending: isPending(row) };
}

/** Reads the operations of core; the ones whose delivery is pending. */
function readCore(reading: Reading): ReadonlySet<string> {
  if (!reading.tables.isUsable('core_operations')) return new Set();
  collect(reading, 'core_operations', coreRows(reading.tables), (row) => coreRow(row, reading.site.id));
  return new Set(reading.scan.waiting);
}

const LINK_KINDS: Record<LinkKind, true> = { intent: true, attempt: true, branch: true, 'branch-delete': true };

/** A link whose operation is gone: whether its delivery is pending cannot be told. */
const linkRows = (hasOperations: boolean): string => `
  SELECT operation_id, kind, ref,
         ${hasOperations ? 'EXISTS (SELECT 1 FROM core_operations WHERE id = operation_id)' : '0'} AS has_operation
  FROM core_operation_links`;

function linkProblem({ kind, has_operation: hasOperation }: Row): Omit<Blocker, 'operation'> | null {
  if (!Object.hasOwn(LINK_KINDS, String(kind))) {
    return {
      reason: 'unknown-kind',
      detail: `the kind ${shown(kind)} of one of its links is not known to this version`,
    };
  }
  if (kind !== 'intent' || hasOperation === 1) return null;
  const detail = 'it is linked to a publication, but its own record is missing: its cache refresh may be pending';
  return { reason: 'missing-evidence', detail };
}

/** The publications that pending deliveries hold. A delivery that does not lead to one blocks the site. */
function readLinks({ db, tables, scan }: Reading, pending: ReadonlySet<string>): void {
  const unlinked = new Set(pending);
  if (tables.isUsable('core_operation_links')) {
    for (const row of db.prepare(linkRows(tables.isUsable('core_operations'))).iterate() as Iterable<Row>) {
      const operation = String(row.operation_id);
      const problem = linkProblem(row);
      if (problem !== null) scan.blockers.push({ ...problem, operation });
      if (row.kind !== 'intent' || !pending.has(operation)) continue;
      scan.waiting.add(String(row.ref));
      unlinked.delete(operation);
    }
  }
  const detail = 'its cache refresh is pending, and no link says of which publication';
  for (const operation of unlinked) scan.blockers.push({ reason: 'missing-evidence', operation, detail });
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
  collect(reading, 'operations', publisherRows(reading.tables), (row) => publisherRow(row, reading.site));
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

export function databaseBytes(db: DatabaseSync): StateScan['database'] {
  const pragma = (name: string): number => Number(db.prepare(`PRAGMA ${name}`).get()?.[name]);
  const pageSize = pragma('page_size');
  return { bytes: pragma('page_count') * pageSize, reusableBytes: pragma('freelist_count') * pageSize };
}

/**
 * The facts of the site, inside a transaction of the caller: all of one moment. `known`: what this connection read
 * before; it is brought up to date.
 */
export function readFacts(db: DatabaseSync, site: ScannedSite, known: KnownRows = new Map()): StateFacts {
  const tables = readStateTables(db);
  const scan: StateFacts = { facts: [], waiting: new Set(), blockers: [...tables.blockers] };
  const reading = { db, site, tables, scan, known };
  defineKnownRow(reading);
  readLinks(reading, readCore(reading));
  readPublisher(reading);
  if (tables.isUsable('branch_operations')) collect(reading, 'branch_operations', BRANCH_ROWS, branchRow);
  return scan;
}

/** The facts and the sizes of the site, in one transaction. */
export function scanState(db: DatabaseSync, site: ScannedSite): StateScan {
  db.exec('BEGIN');
  try {
    const stored = storedBytes(db, readStateTables(db));
    return { ...readFacts(db, site), stored, database: databaseBytes(db) };
  } finally {
    rollBack(db);
  }
}
