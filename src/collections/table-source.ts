// Where the raw table of a collection is read when a command needs it (structured-content.md §5.5): a working
// folder's table from the folder, any other source's from its selected snapshot, where the sync kept it. A folder
// the caller names (a publisher over a fixed content root) is read the same way as a working folder. Nothing
// upstream is read, and nothing is written.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type Collection,
  columnRequests,
  type Model,
  parseRawTable,
  type RawTable,
  readTable,
  TABLE_LIMITS,
  tableFormatOf,
} from '@foliwake/tabular-core';

import type { Site } from '../sites/config.js';
import type { SourceConfig } from '../sources/config.js';
import { readLocalTableFile } from '../sources/local-markdown/table-files.js';
import { isWorkingFolder, readManifest, readSelection, snapshotDir } from '../sources/snapshots.js';
import { openWorkingFolder } from '../sources/working-folder.js';
import { tableFile } from './table-read.js';

/** A refusal with its code; the message names files, rows and columns, never a value. */
export class CollectionProblem extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Reads the raw table a collection derives from (the columns its model maps). */
export interface CollectionTables {
  read(collection: Collection, model: Model): Promise<RawTable>;
  /** Where a collection's table is read: a folder, or a source's selected snapshot. */
  from(collection: Collection): 'folder' | 'snapshot';
}

/** A table file only: a `.csv`, `.json` or `.jsonl` path, and no Sheet tab. */
export function checkTableFile(collection: Collection): void {
  if (tableFormatOf(collection.from.path) === null) {
    throw new CollectionProblem(
      'COLLECTION_TABLE_INVALID',
      `${collection.from.path} is not a .csv, .json or .jsonl file`,
    );
  }
  if (collection.from.tab !== null) {
    throw new CollectionProblem('COLLECTION_TABLE_INVALID', '"from.tab" names a Sheet tab, and the table is a file');
  }
}

async function folderTable(root: string, sourceId: string, collection: Collection, model: Model) {
  const { path: file } = collection.from;
  const request = { scanId: 'read', path: file, maxBytes: TABLE_LIMITS.maxBytes };
  const result = await readLocalTableFile(sourceId, root, request, [file]);
  if (result.kind !== 'ready') throw new CollectionProblem(result.diagnostic.code, result.diagnostic.message);
  return readTable(result.bytes, tableFormatOf(file)!, columnRequests(model, collection));
}

function sourceOf(site: Site, collection: Collection): SourceConfig {
  const source = site.sources.find((s) => s.id === collection.from.source);
  if (source) return source;
  throw new CollectionProblem('COLLECTION_SOURCE_UNKNOWN', `the site has no source "${collection.from.source}"`);
}

type SnapshotId = `ss_${string}`;

async function snapshotTable(site: Site, source: SourceConfig, snapshot: SnapshotId, collection: Collection) {
  const manifest = await readManifest(site, source.id, snapshot);
  const digest = manifest.tables?.[collection.from.path];
  if (digest === undefined) {
    const why = `the selected snapshot of "${source.id}" holds no table ${collection.from.path}; sync the source`;
    throw new CollectionProblem('COLLECTION_NEEDS_SYNC', why);
  }
  return parseRawTable(await readFile(tableFile(snapshotDir(site, source.id, snapshot), digest)));
}

/**
 * The tables of a configured site. A source's snapshot is the one selected when it is first read, and stays so
 * for every later read of this reader: one operation reads one selection of each source.
 */
export function siteTables(site: Site): CollectionTables {
  const selections = new Map<string, Promise<SnapshotId | null>>();
  const selected = (source: SourceConfig) => {
    if (!selections.has(source.id))
      selections.set(
        source.id,
        readSelection(site, source.id).then((s) => s?.snapshot ?? null),
      );
    return selections.get(source.id)!;
  };
  return {
    from: (collection) => (isWorkingFolder(sourceOf(site, collection)) ? 'folder' : 'snapshot'),
    async read(collection, model) {
      checkTableFile(collection);
      const source = sourceOf(site, collection);
      if (isWorkingFolder(source)) return folderTable(await openWorkingFolder(source), source.id, collection, model);
      const snapshot = await selected(source);
      if (snapshot === null)
        throw new CollectionProblem('SOURCE_NOT_SYNCED', `source "${source.id}" has no selected snapshot`);
      return snapshotTable(site, source, snapshot, collection);
    },
  };
}

/**
 * The tables of a folder: a single-source folder holds every source's paths (a collection of another source reads
 * nothing from it); a combined one holds each source under `<source>/`.
 */
export function folderTables(root: string, sourceRoots: readonly string[] | null = null): CollectionTables {
  return {
    from: () => 'folder',
    async read(collection, model) {
      checkTableFile(collection);
      const { source } = collection.from;
      if (sourceRoots === null) return folderTable(root, source, collection, model);
      if (!sourceRoots.includes(source)) {
        throw new CollectionProblem('COLLECTION_SOURCE_UNKNOWN', `the site has no source "${source}"`);
      }
      return folderTable(path.join(root, source), source, collection, model);
    },
  };
}
