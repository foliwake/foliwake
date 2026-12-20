// Which table files one source sync reads (docs/contracts/structured-content.md §5.5): every collection of the live
// code and of the code waiting in preview that names this source. Requests for one path are read once, with the
// union of their columns; each code's own columns are kept, so a failure the waiting code alone causes can be read
// again with the live columns.
import {
  type Collection,
  type CollectionSite,
  type ColumnRequest,
  columnRequests,
  type TableFormat,
  tableFormatOf,
} from '@foliwake/tabular-core';

/** The collections of the live code and of the code waiting in preview, captured when a sync job is accepted. */
export interface CollectionConfigs {
  live: CollectionSite | null;
  waiting: CollectionSite | null;
  /** Why a code's collections could not be read (a damaged release); reported, never guessed. */
  problems?: string[];
}

export type CodeRole = 'live' | 'waiting';

export interface WantedCollection {
  name: string;
  role: CodeRole;
}

export interface TableRequest {
  path: string;
  format: TableFormat;
  /** The columns the live code reads; null when only the waiting code names the path. */
  live: ColumnRequest[] | null;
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

function merged(into: ColumnRequest[] | null, more: readonly ColumnRequest[]): ColumnRequest[] {
  const out = [...(into ?? [])];
  for (const column of more) if (!out.some((c) => sameColumn(c, column))) out.push(column);
  return out;
}

function problemOf(collection: Collection): string | null {
  if (tableFormatOf(collection.from.path) === null) {
    return `${collection.from.path} is not a table file (.csv, .json or .jsonl)`;
  }
  if (collection.from.tab !== null) return `"from.tab" names a Sheet tab, and ${collection.from.path} is a file`;
  return null;
}

function collectionsOf(site: CollectionSite | null, sourceId: string): Collection[] {
  return [...(site?.collections.values() ?? [])].filter((c) => c.from.source === sourceId);
}

/** The table files a sync of `sourceId` reads, by path, and the collections it cannot serve. */
export function tableRequests(configs: CollectionConfigs, sourceId: string) {
  const byPath = new Map<string, TableRequest>();
  const problems: RequestProblem[] = [];
  for (const role of ['live', 'waiting'] as const) {
    const site = configs[role];
    for (const collection of collectionsOf(site, sourceId)) {
      const problem = problemOf(collection);
      if (problem !== null) {
        problems.push({ collection: collection.name, role, message: problem });
        continue;
      }
      const path = collection.from.path;
      const request = byPath.get(path) ?? {
        path,
        format: tableFormatOf(path)!,
        live: null,
        waiting: null,
        wanted: [],
      };
      request[role] = merged(request[role], columnRequests(site!.models.get(collection.model)!, collection));
      request.wanted.push({ name: collection.name, role });
      byPath.set(path, request);
    }
  }
  const requests = [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { requests, problems };
}

/** The columns of a request's first read: both codes' together. */
export function unionColumns(request: TableRequest): ColumnRequest[] {
  return merged(request.live, request.waiting ?? []);
}
