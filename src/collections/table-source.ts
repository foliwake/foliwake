// Where the raw table of a collection is read when a command needs it (structured-content.md §5.5): a working
// folder's table from the folder, any other source's from its selected snapshot, where the sync kept it. A folder
// the caller names (a publisher over a fixed content root) is read the same way as a working folder. Nothing
// upstream is read, and nothing is written.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  bytesDigest,
  type Collection,
  type ColumnRequest,
  columnRequests,
  type Model,
  parseRawTable,
  type RawTable,
  readTable,
  tableDigest,
  TABLE_LIMITS,
  tableFormatOf,
  TabularError,
} from '@foliwake/tabular-core';

import type { Site } from '../sites/config.js';
import { type SourceConfig, SourceError } from '../sources/config.js';
import { readLocalTableFile } from '../sources/local-markdown/table-files.js';
import { snapshotReadError } from '../sources/snapshot-records.js';
import { isWorkingFolder, readManifest, readSelection, snapshotDir } from '../sources/snapshots.js';
import { openWorkingFolder } from '../sources/working-folder.js';
import type { CodeReaders } from './access-marks.js';
import { CollectionProblem } from './collection-problem.js';
import { tableKey } from './requests.js';
import { tableFile } from './table-read.js';
import { readFolderDocuments } from './document-folder.js';
import { checkFolderDocumentRoots, checkSnapshotDocumentRoots } from './document-roots.js';
import type { DocumentReading } from './document-records.js';
import { readSnapshotDocuments } from './document-snapshot.js';

export { CollectionProblem };

/** A table can be read directly or through a collection model. */
type TableSource = Pick<Collection, 'from'>;

export interface CollectionTables {
  raw(from: Collection['from'], columns: ColumnRequest[]): Promise<RawTable>;
  /** `readers`: of the code that reads it; its documents are searched for marks of closed blocks. */
  read(collection: Collection, model: Model, readers: CodeReaders): Promise<RawTable>;
  /** Refuses when the documents of a collection are not where it declares them, so nothing keeps them private. */
  requireDocuments(collection: Collection): Promise<void>;
  /** Whether a working folder holds them: without the collection they would be ordinary content there at once. */
  hasOpenDocuments(collection: Collection): Promise<boolean>;
  /** Where a collection's table is read: a folder, or a source's selected snapshot. */
  from(collection: TableSource): 'folder' | 'snapshot';
}

/** A table file only: a `.csv`, `.json` or `.jsonl` path, and no Sheet tab. A folder holds no Sheets. */
export function checkTableFile(collection: TableSource): void {
  if (collection.from.documents) {
    throw new CollectionProblem('COLLECTION_TABLE_INVALID', 'a document collection needs its model to be read');
  }
  if (tableFormatOf(collection.from.path) === null) {
    const why = `${collection.from.path} is not a .csv, .json or .jsonl file, and a folder holds no Google Sheets`;
    throw new CollectionProblem('COLLECTION_TABLE_INVALID', why);
  }
  if (collection.from.tab !== null) {
    throw new CollectionProblem('COLLECTION_TABLE_INVALID', '"from.tab" names a Sheet tab, and the table is a file');
  }
}

async function folderTable(
  root: string,
  sourceId: string,
  collection: TableSource,
  columns: ColumnRequest[],
  physicalLines: boolean,
  observe?: (digest: string) => void,
) {
  const { path: file } = collection.from;
  const request = { scanId: 'read', path: file, maxBytes: TABLE_LIMITS.maxBytes };
  const result = await readLocalTableFile(sourceId, root, request, [file]);
  if (result.kind !== 'ready') throw new CollectionProblem(result.diagnostic.code, result.diagnostic.message);
  observe?.(bytesDigest(result.bytes));
  return readTable(result.bytes, tableFormatOf(file)!, columns, TABLE_LIMITS, { physicalLines });
}

/** A snapshot holds table files and Sheet tabs; a file path never names a tab. */
function checkSnapshotTable(collection: TableSource): void {
  if (tableFormatOf(collection.from.path) !== null) checkTableFile(collection);
}

function sourceOf(site: Site, collection: TableSource): SourceConfig {
  const source = site.sources.find((s) => s.id === collection.from.source);
  if (source) return source;
  throw new CollectionProblem('COLLECTION_SOURCE_UNKNOWN', `the site has no source "${collection.from.source}"`);
}

type SnapshotId = `ss_${string}`;

/** The documents of a collection that a snapshot keeps: its folder and the digest of each file. */
async function snapshotDocuments(site: Site, source: SourceConfig, snapshot: SnapshotId, { from }: TableSource) {
  const manifest = await readManifest(site, source.id, snapshot);
  checkSnapshotDocumentRoots(source.id, manifest, [from.path]);
  return { folder: snapshotDir(site, source.id, snapshot), files: manifest.collection_documents![from.path]! };
}

async function snapshotTable(site: Site, source: SourceConfig, snapshot: SnapshotId, collection: TableSource) {
  const manifest = await readManifest(site, source.id, snapshot);
  const digest = manifest.tables?.[tableKey(collection.from)];
  if (digest === undefined) {
    const what =
      collection.from.tab === null ? collection.from.path : `${collection.from.path}, tab "${collection.from.tab}"`;
    const why = `the selected snapshot of "${source.id}" holds no table ${what}; sync the source`;
    throw new CollectionProblem('COLLECTION_NEEDS_SYNC', why);
  }
  const folder = snapshotDir(site, source.id, snapshot);
  const bytes = await readFile(tableFile(folder, digest)).catch(async (error: unknown) => {
    throw await snapshotReadError(folder, source.id, error);
  });
  if (bytesDigest(bytes) !== digest) throw new CollectionProblem('COLLECTION_TABLE_INVALID', 'table digest mismatch');
  return parseRawTable(bytes);
}

/** The snapshot of each snapshot-mode source an operation pinned its pages with (its `inputs`). */
export type PinnedSnapshots = Readonly<Record<string, { snapshot: string }>>;

/**
 * Whatever else fails while a table is read (a file of the state folder gone, a permission) is reported without
 * its local path: the source and the path inside it, and the system's error code.
 */
async function safely<T>(collection: TableSource, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof TabularError || error instanceof CollectionProblem) throw error;
    if (error instanceof SourceError && error.shown !== null) throw new CollectionProblem(error.code, error.shown);
    if (error instanceof Error && error.name === 'AbortError') throw error;
    const code = (error as NodeJS.ErrnoException).code;
    const why = typeof code === 'string' && /^E[A-Z]+$/.test(code) ? ` (${code})` : '';
    const { source, path: file } = collection.from;
    const message = `the table ${source}:${file} cannot be read${why}; sync the source and try again`;
    throw new CollectionProblem('COLLECTION_TABLE_UNREADABLE', message);
  }
}

/** Whether a folder holds the documents of a collection, where its code declares them. */
const holdsDocuments = (folder: string, root: string): Promise<boolean> =>
  checkFolderDocumentRoots(folder, [root]).then(
    () => true,
    (error: unknown) => {
      if (error instanceof SourceError) return false;
      throw error;
    },
  );

/**
 * The tables of a configured site, for one operation. With `pinned` (the snapshots the operation pinned its pages
 * with), a snapshot-mode source's table is read from exactly that snapshot, never from a later selection; without
 * it, from the selection found at the first read, which this reader keeps. Make one reader per operation.
 */
export function siteTables(
  site: Site,
  pinned: PinnedSnapshots | null = null,
  observe?: (digest: string) => void,
): CollectionTables {
  const selections = new Map<string, Promise<SnapshotId | null>>();
  const selected = (source: SourceConfig): Promise<SnapshotId | null> => {
    if (pinned !== null) return Promise.resolve((pinned[source.id]?.snapshot as SnapshotId | undefined) ?? null);
    if (!selections.has(source.id)) {
      selections.set(
        source.id,
        readSelection(site, source.id).then((s) => s?.snapshot ?? null),
      );
    }
    return selections.get(source.id)!;
  };
  const snapshotOf = async (source: SourceConfig): Promise<SnapshotId> => {
    const snapshot = await selected(source);
    if (snapshot !== null) return snapshot;
    throw new CollectionProblem('SOURCE_NOT_SYNCED', `source "${source.id}" has no selected snapshot`);
  };
  const read = async (collection: TableSource, columns: () => ColumnRequest[], physical = false) => {
    const source = sourceOf(site, collection);
    if (isWorkingFolder(source)) {
      checkTableFile(collection);
      const root = await openWorkingFolder(source);
      return folderTable(root, source.id, collection, columns(), physical, observe);
    }
    checkSnapshotTable(collection);
    return snapshotTable(site, source, await snapshotOf(source), collection);
  };
  const readDocuments = async (reading: DocumentReading) => {
    const { collection } = reading;
    const source = sourceOf(site, collection);
    if (isWorkingFolder(source)) return readFolderDocuments(await openWorkingFolder(source), reading);
    const { folder, files } = await snapshotDocuments(site, source, await snapshotOf(source), collection);
    return readSnapshotDocuments(folder, files, reading);
  };
  const hasOpenDocuments = async ({ from }: Collection): Promise<boolean> => {
    const source = site.sources.find(({ id }) => id === from.source);
    if (!source?.enabled || !isWorkingFolder(source)) return false;
    return holdsDocuments(await openWorkingFolder(source), from.path);
  };
  const requireDocuments = async (collection: Collection) => {
    const source = sourceOf(site, collection);
    if (!source.enabled) return; // no page comes from it either
    if (isWorkingFolder(source)) {
      await checkFolderDocumentRoots(await openWorkingFolder(source), [collection.from.path]);
    } else await snapshotDocuments(site, source, await snapshotOf(source), collection);
  };
  return {
    from: (collection) => (isWorkingFolder(sourceOf(site, collection)) ? 'folder' : 'snapshot'),
    raw: (from, columns) => safely({ from }, () => read({ from }, () => columns, true)),
    read: (collection, model, readers) =>
      safely(collection, async () => {
        if (!collection.from.documents) return read(collection, () => columnRequests(model, collection));
        const table = await readDocuments({ collection, model, readers });
        observe?.(tableDigest(table));
        return table;
      }),
    requireDocuments: (collection) => safely(collection, () => requireDocuments(collection)),
    hasOpenDocuments: (collection) => safely(collection, () => hasOpenDocuments(collection)),
  };
}

/**
 * The tables of a folder: a single-source folder holds every source's paths (a collection of another source reads
 * nothing from it); a combined one holds each source under `<source>/`.
 */
export function folderTables(root: string, sourceRoots: readonly string[] | null = null): CollectionTables {
  const folderOf = (source: string): string => {
    if (sourceRoots !== null && !sourceRoots.includes(source)) {
      throw new CollectionProblem('COLLECTION_SOURCE_UNKNOWN', `the site has no source "${source}"`);
    }
    return sourceRoots === null ? root : path.join(root, source);
  };
  const raw = async (from: Collection['from'], columns: ColumnRequest[], physical = true) => {
    checkTableFile({ from });
    return safely({ from }, () => folderTable(folderOf(from.source), from.source, { from }, columns, physical));
  };
  return {
    from: () => 'folder',
    raw,
    read: (collection, model, readers) =>
      collection.from.documents
        ? safely(collection, () =>
            readFolderDocuments(folderOf(collection.from.source), { collection, model, readers }),
          )
        : raw(collection.from, columnRequests(model, collection), false),
    requireDocuments: (collection) =>
      safely(collection, async () =>
        checkFolderDocumentRoots(folderOf(collection.from.source), [collection.from.path]),
      ),
    hasOpenDocuments: async ({ from }) => holdsDocuments(folderOf(from.source), from.path),
  };
}
