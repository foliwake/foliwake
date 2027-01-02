// Which table files one source sync reads (docs/contracts/structured-content.md §5.5): every collection of the live
// code, of the code waiting in preview and of the prepared code a migration sync names (`sync --code`) that names
// this source. Requests for one path are read once, with the union of their columns; the live code's columns are
// kept apart, so a failure that only other code causes can be read again with the live columns.
import {
  type Collection,
  type ColumnRequest,
  columnRequests,
  type TableFormat,
  tableFormatOf,
} from '@foliwake/tabular-core';

import type { CodeCollections } from './site-code.js';

/** The collections of the live code and of the code waiting in preview, captured when a sync job is accepted. */
export interface CollectionConfigs {
  live: CodeCollections | null;
  waiting: CodeCollections | null;
  /**
   * The collections of the prepared code a migration sync names (`sync --code`), when it is neither the live nor
   * the waiting code. It is read as the waiting code is: it never blocks live.
   */
  prepared?: CodeCollections | null;
  /** Why a code's collections could not be read (a damaged release); reported, never guessed. */
  problems?: string[];
  /** Why the prepared code's collections could not be read; reported, never guessed. */
  preparedProblems?: string[];
  /** Working document definitions are accepted for the first sync, before the code is prepared. */
  workingDocuments?: CodeCollections | null;
}

/** Whose collection a request serves: the live code's decides; the others' never block it. */
export type CodeRole = 'live' | 'waiting' | 'prepared';

const ROLES: readonly CodeRole[] = ['live', 'waiting', 'prepared'];

export interface WantedCollection {
  name: string;
  role: CodeRole;
}

export interface TableRequest {
  redirect?: Collection['from'];
  /** What the snapshot manifest keeps the raw table under: a file's path, or a Sheet tab's tableKey. */
  key: string;
  path: string;
  /** A Sheet's tab (null: the first tab); always null for a file. */
  tab: string | null;
  format: TableFormat;
  /** The columns the live code reads; null when only other code names the path. */
  live: ColumnRequest[] | null;
  /** The columns the waiting and the prepared code read; null when only the live code names the path. */
  waiting: ColumnRequest[] | null;
  wanted: WantedCollection[];
}

/** A collection that names this source but no table file it can read. */
export interface RequestProblem {
  collection: string;
  role: CodeRole;
  message: string;
}

const sameColumn = (a: ColumnRequest, b: ColumnRequest): boolean =>
  a.column === b.column && a.localized === b.localized;

export function merged(into: ColumnRequest[] | null, more: readonly ColumnRequest[]): ColumnRequest[] {
  const out = [...(into ?? [])];
  for (const column of more) if (!out.some((c) => sameColumn(c, column))) out.push(column);
  return out;
}

function problemOf(collection: Collection): string | null {
  const format = tableFormatOf(collection.from.path);
  if (format !== null && collection.from.tab !== null) {
    return `"from.tab" names a Sheet tab, and ${collection.from.path} is a file`;
  }
  return null;
}

/**
 * Where the raw table of a collection's input is kept in a snapshot (manifest `tables`): a table file under its path;
 * a Sheet tab under its path, a backslash (no path holds one) and its tab ("" for the first tab).
 */
export function tableKey(from: Pick<Collection['from'], 'path' | 'tab'>): string {
  return tableFormatOf(from.path) === null ? `${from.path}\\${from.tab ?? ''}` : from.path;
}

/** The plugin operation that reads a request's table: `readTable` for a Sheet tab, else `readTableFile`. */
export function operationOf(request: Pick<TableRequest, 'format'>): 'readTable' | 'readTableFile' {
  return request.format === 'sheet' ? 'readTable' : 'readTableFile';
}

/** How reports name a table: its path, and a Sheet's tab. */
export function tableLabel(request: Pick<TableRequest, 'path' | 'tab' | 'format'>): string {
  if (request.format !== 'sheet') return request.path;
  return request.tab === null ? `${request.path} (first tab)` : `${request.path}, tab "${request.tab}"`;
}

function collectionsOf(site: CodeCollections | null, sourceId: string): Collection[] {
  return [...(site?.collections.values() ?? [])].filter((c) => c.from.source === sourceId);
}

/** The table files a sync of `sourceId` reads, by path, and the collections it cannot serve. */
export function tableRequests(configs: CollectionConfigs, sourceId: string) {
  const byPath = new Map<string, TableRequest>();
  const problems: RequestProblem[] = [];
  for (const role of ROLES) {
    const site = configs[role] ?? null;
    for (const collection of collectionsOf(site, sourceId)) {
      if (collection.from.documents) continue;
      const problem = problemOf(collection);
      if (problem !== null) {
        problems.push({ collection: collection.name, role, message: problem });
        continue;
      }
      const { path, tab } = collection.from;
      const key = tableKey(collection.from);
      const format = tableFormatOf(path) ?? 'sheet';
      const request = byPath.get(key) ?? { key, path, tab, format, live: null, waiting: null, wanted: [] };
      const columns = role === 'live' ? 'live' : 'waiting';
      request[columns] = merged(request[columns], columnRequests(site!.models.get(collection.model)!, collection));
      request.wanted.push({ name: collection.name, role });
      byPath.set(key, request);
    }
  }
  const requests = [...byPath.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { requests, problems };
}

/** The columns of a request's first read: both codes' together. */
export function unionColumns(request: TableRequest): ColumnRequest[] {
  return merged(request.live, request.waiting ?? []);
}

/** What a plugin is told in create(): the table files and Sheet tabs it reads, and those live code does not read. */
export function sessionTables(requests: readonly TableRequest[] | undefined) {
  const files = (requests ?? []).filter((r) => r.format !== 'sheet');
  const sheets = (requests ?? []).filter((r) => r.format === 'sheet');
  const named = (list: TableRequest[]) => list.map(({ path, tab }) => ({ path, tab }));
  return {
    tableFiles: files.map((r) => r.path),
    waitingTableFiles: files.filter((r) => r.live === null).map((r) => r.path),
    tables: named(sheets),
    waitingTables: named(sheets.filter((r) => r.live === null)),
  };
}
