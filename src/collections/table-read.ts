// The state of one sync's table reading (moved out of sync-tables.ts): the tables a snapshot keeps (on disk, by
// digest, charged against the snapshot budget), the reports by code, and the derivation and storing of versions.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type CollectionSite,
  type Derived,
  derive,
  parseRawTable,
  type RawTable,
  TabularError,
} from '@foliwake/tabular-core';

import { redirectRows } from '../redirects/rows.js';
import type { Digest } from '../shared/canonical.js';
import type { SourceDiagnostic } from '../sources/plugin-api.js';
import { type JobContext, diag } from '../sources/sync-job.js';
import { type CodeRole, operationOf, type RequestProblem, tableLabel, type TableRequest } from './requests.js';

/** A raw table on its way to the snapshot: serialized once (the parsed table is gone), with its digest and size. */
export interface StagedTable {
  digest: Digest;
  size: number;
  bytes: Uint8Array;
}

/** What a failure carries besides its code and message: the operation, and the source's fix and retry advice. */
export interface FailureDetail {
  operation?: SourceDiagnostic['operation'];
  fix?: string | null;
  retryable?: boolean | null;
  retryAfterMs?: number | null;
}

/** The folder of a snapshot that holds its raw tables. */
export const TABLES_DIR = 'tables';

/** The requests of a sync, captured before its session opens (the plugin is told the paths in create()). */
export interface TablePlan {
  live: CollectionSite | null;
  waiting: CollectionSite | null;
  /** The prepared code a migration sync names (`sync --code`), when it is neither live nor waiting. */
  prepared?: CollectionSite | null;
  requests: TableRequest[];
  problems: RequestProblem[];
  /** Why the collections of the waiting or the prepared code could not be read. */
  codeProblems: { role: Exclude<CodeRole, 'live'>; message: string }[];
}

/** A version the sync derived and stored, with the code it was derived for (its ID only: rows are not held). */
export interface RoleVersion {
  role: CodeRole;
  id: string;
}

export interface TablesOutcome {
  /** Table key (requests.ts tableKey) → table digest: the snapshot manifest's `tables`. */
  tables: Record<string, Digest>;
  diagnostics: SourceDiagnostic[];
  versions: RoleVersion[];
  /** True when the tables were kept from the base snapshot (a scoped sync). */
  kept?: boolean;
  /** Keys of the Sheet tabs kept from a read without a revision marker (§5.6): the manifest records them. */
  unmarked?: string[];
}

/** The snapshot budget the raw tables share with the pages and media of the sync. */
export interface SnapshotBudget {
  used(): number;
  max: number;
}

/** How a warning names the code it is about; live code's errors need no name. */
const NAMES: Record<Exclude<CodeRole, 'live'>, string> = {
  waiting: 'the code waiting in preview',
  prepared: 'the prepared code of the migration',
};

/** The file of a raw table in a snapshot folder. */
export function tableFile(snapshotDir: string, digest: string): string {
  return path.join(snapshotDir, TABLES_DIR, `${digest.slice('sha256:'.length)}.json`);
}

export class TableRead {
  readonly diagnostics: SourceDiagnostic[] = [];
  readonly versions: RoleVersion[] = [];
  readonly tables: Record<string, Digest> = {};
  private keptBytes = 0;
  private readonly kept = new Map<string, number>();
  private holding = 0;

  constructor(
    readonly job: JobContext,
    private readonly plan: TablePlan,
    private readonly tmp: string,
    readonly budget: SnapshotBudget,
  ) {}

  report(role: CodeRole, code: string, message: string, detail: FailureDetail = {}): void {
    const severity = role === 'live' ? 'error' : 'warning';
    const text = role === 'live' ? message : `${NAMES[role]}: ${message}`;
    const { operation = 'readTableFile', fix, retryable, retryAfterMs } = detail;
    const advice = {
      ...(typeof fix === 'string' ? { fix: this.job.redact(fix) } : {}),
      ...(typeof retryable === 'boolean' ? { retryable } : {}),
    };
    this.diagnostics.push(diag(this.job.source, operation, code, this.job.redact(text), { severity, ...advice }));
    // A live table the upstream rate-limited fails the sync: its wait is the job's, as for pages (GAQ-14).
    if (role === 'live' && code === 'SOURCE_RATE_LIMITED' && typeof retryAfterMs === 'number') {
      this.job.retryAfterMs = Math.max(this.job.retryAfterMs ?? 0, retryAfterMs);
    }
  }

  /** A warning of the sync whatever code reads the table (a Sheet read without a revision). */
  note(code: string, message: string, operation: SourceDiagnostic['operation'] = 'readTable'): void {
    const warning = diag(this.job.source, operation, code, this.job.redact(message), { severity: 'warning' });
    this.diagnostics.push(warning);
  }

  /** A failure of a request: an error for each live collection, a warning for each of other code. */
  failRequest(request: TableRequest, code: string, message: string, detail: FailureDetail = {}): void {
    if (request.redirect) {
      this.note(code, `Redirects in ${tableLabel(request)}: ${message}`, operationOf(request));
    }
    const full = { operation: operationOf(request), ...detail };
    for (const role of new Set(request.wanted.map((w) => w.role))) {
      const names = request.wanted.filter((w) => w.role === role).map((w) => w.name);
      this.report(role, code, `collection ${names.join(', ')}: ${tableLabel(request)}: ${message}`, full);
    }
  }

  /** Bytes the snapshot can still take: its budget less pages, media and the tables kept so far. */
  room(): number {
    return this.budget.max - this.budget.used() - this.keptBytes;
  }

  /** Keeps a raw table once per digest for `file`; false (and nothing kept) when it would pass `room`. */
  async keep(file: string, table: StagedTable, room = this.room()): Promise<boolean> {
    if (!this.kept.has(table.digest)) {
      if (table.size > room) return false;
      await mkdir(path.join(this.tmp, TABLES_DIR), { recursive: true });
      await this.write(tableFile(this.tmp, table.digest), table.bytes);
      this.keptBytes += table.size;
      this.kept.set(table.digest, table.size);
    }
    this.tables[file] = table.digest;
    return true;
  }

  /** Writes a table file; a failed write leaves no partial file behind. */
  private async write(target: string, bytes: Uint8Array): Promise<void> {
    try {
      await this.job.options.tableSeams?.write?.(target);
      await writeFile(target, bytes);
    } catch (error) {
      await rm(target, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** The table of `file`, read back from the snapshot folder: one at a time, for its derivation. */
  async load(file: string): Promise<RawTable> {
    return parseRawTable(await readFile(tableFile(this.tmp, this.tables[file]!)));
  }

  /** The bytes replacing the table of `file` frees: none while another path keeps the same table. */
  freedBy(file: string): number {
    const digest = this.tables[file]!;
    const shared = Object.entries(this.tables).some(([other, d]) => other !== file && d === digest);
    return shared ? 0 : this.kept.get(digest)!;
  }

  /** `file` takes the table `from` keeps; `from` keeps nothing after it. */
  replace(file: string, previous: string, from: string): void {
    if (this.tables[file] !== previous) throw new Error(`internal: ${file} changed while its union was written`);
    this.tables[file] = this.tables[from]!;
    delete this.tables[from];
  }

  /** Forgets a mapping that was never taken (a failed union): its file stays only if another path keeps it. */
  forget(file: string): void {
    delete this.tables[file];
  }

  /** Removes the table `digest` from the snapshot folder when no path keeps it any more. */
  async dropUnused(digest: Digest): Promise<void> {
    if (Object.values(this.tables).includes(digest) || !this.kept.has(digest)) return;
    await rm(tableFile(this.tmp, digest), { force: true });
    this.keptBytes -= this.kept.get(digest)!;
    this.kept.delete(digest);
  }

  /** Counts the parsed tables held at once (TEST seam `tableSeams.held`). */
  held(change: number): void {
    this.holding += change;
    this.job.options.tableSeams?.held?.(this.holding);
  }

  /**
   * A failure that only the columns other code adds causes: a warning for each code but live that reads the path.
   */
  reportOthers(request: TableRequest, code: string, message: string, detail: FailureDetail = {}): void {
    if (request.redirect) this.note(code, `Redirects: ${message}`, operationOf(request));
    for (const role of new Set(request.wanted.map((w) => w.role))) {
      if (role !== 'live') this.report(role, code, message, detail);
    }
  }

  /** Derives every collection a path serves, and stores each version at once: no rows are held after it. */
  async deriveAll(request: TableRequest, table: RawTable): Promise<void> {
    if (request.redirect) {
      const { errors } = redirectRows(request.redirect, table);
      for (const { code, at, column, fix } of errors.slice(0, 20)) {
        this.note(code, `${tableLabel(request)}, row ${at.row}, ${column}: ${fix}`, operationOf(request));
      }
    }
    for (const wanted of request.wanted) {
      const site = this.plan[wanted.role]!;
      const collection = site.collections.get(wanted.name)!;
      let derived: Derived;
      try {
        const options = { signal: this.job.controller.signal };
        derived = derive(table, site.models.get(collection.model)!, collection, options);
      } catch (error) {
        if (!(error instanceof TabularError)) throw error;
        const operation = operationOf(request);
        this.report(wanted.role, error.code, `collection ${wanted.name}: ${error.message}`, { operation });
        continue;
      }
      await storeVersion(this, wanted.role, derived);
    }
  }
}

/** A version goes to the store before anything is selected; another code's version not written is a warning. */
export async function storeVersion(read: TableRead, role: CodeRole, derived: Derived): Promise<void> {
  const write = read.job.options.collectionVersions;
  try {
    await write?.(derived);
    read.versions.push({ role, id: derived.version.id });
  } catch (error) {
    if (role === 'live' || read.job.controller.signal.aborted) throw error;
    const why = error instanceof Error ? error.message : String(error);
    read.report(role, 'COLLECTION_VERSION_UNWRITTEN', `version ${derived.version.id} was not stored: ${why}`);
  }
}
