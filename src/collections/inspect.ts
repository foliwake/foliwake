// `foliwake collection check` and `show` (docs/contracts/structured-content.md §5.5): the models and collections of
// the working tree, each derived from its table as a sync would keep it. A working folder's table is read from the
// folder; any other source's from its selected snapshot. Nothing is written, nothing upstream is read.
import { readFile } from 'node:fs/promises';

import {
  type Collection,
  type CollectionSite,
  columnRequests,
  type Derived,
  derive,
  type Model,
  parseRawTable,
  type RawTable,
  readTable,
  TABLE_LIMITS,
  tableFormatOf,
  TabularError,
} from '@foliwake/tabular-core';

import type { Site } from '../sites/config.js';
import type { SourceConfig } from '../sources/config.js';
import { readLocalTableFile } from '../sources/local-markdown/table-files.js';
import { isWorkingFolder, readManifest, readSelection, snapshotDir } from '../sources/snapshots.js';
import { openWorkingFolder } from '../sources/working-folder.js';
import { collectionSiteOf, workingTreeCollectionFiles } from './site-code.js';
import { tableFile } from './sync-tables.js';

/** A refusal with its code; the message names files, rows and columns, never a value. */
export class CollectionProblem extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface CollectionReport {
  name: string;
  model: string;
  source: string;
  path: string;
  /** Where the table was read: the working folder, or the source's selected snapshot. */
  from: 'folder' | 'snapshot' | null;
  derived: Derived | null;
  problem: { code: string; message: string } | null;
}

export interface CollectionInspection {
  /** The site setting `collections` is on: syncs read the tables. */
  enabled: boolean;
  /** The code's models and collections, or null when it has none or they are refused. */
  site: CollectionSite | null;
  /** Why the files are refused (the code release would be refused too); null when they are not. */
  codeProblem: { code: string; message: string } | null;
  collections: CollectionReport[];
}

function problemOf(error: unknown): { code: string; message: string } {
  if (error instanceof TabularError || error instanceof CollectionProblem)
    return { code: error.code, message: error.message };
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    return { code: error.code, message: error.message };
  }
  throw error;
}

function sourceOf(site: Site, collection: Collection): SourceConfig {
  const source = site.sources.find((s) => s.id === collection.from.source);
  if (source) return source;
  throw new CollectionProblem('COLLECTION_SOURCE_UNKNOWN', `the site has no source "${collection.from.source}"`);
}

async function folderTable(source: SourceConfig, collection: Collection, model: Model): Promise<RawTable> {
  const root = await openWorkingFolder(source);
  const { path } = collection.from;
  const request = { scanId: 'inspect', path, maxBytes: TABLE_LIMITS.maxBytes };
  const result = await readLocalTableFile(source.id, root, request, [path]);
  if (result.kind !== 'ready') throw new CollectionProblem(result.diagnostic.code, result.diagnostic.message);
  return readTable(result.bytes, tableFormatOf(path)!, columnRequests(model, collection));
}

async function snapshotTable(site: Site, source: SourceConfig, collection: Collection): Promise<RawTable> {
  const selection = await readSelection(site, source.id);
  if (!selection) throw new CollectionProblem('SOURCE_NOT_SYNCED', `source "${source.id}" has no selected snapshot`);
  const manifest = await readManifest(site, source.id, selection.snapshot);
  const digest = manifest.tables?.[collection.from.path];
  if (digest === undefined) {
    const why = `the selected snapshot of "${source.id}" holds no table ${collection.from.path}; sync the source`;
    throw new CollectionProblem('COLLECTION_NEEDS_SYNC', why);
  }
  return parseRawTable(await readFile(tableFile(snapshotDir(site, source.id, selection.snapshot), digest)));
}

function checkFile(collection: Collection): void {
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

async function inspectOne(site: Site, code: CollectionSite, collection: Collection): Promise<CollectionReport> {
  const report: CollectionReport = {
    name: collection.name,
    model: collection.model,
    source: collection.from.source,
    path: collection.from.path,
    from: null,
    derived: null,
    problem: null,
  };
  try {
    checkFile(collection);
    const source = sourceOf(site, collection);
    const model = code.models.get(collection.model)!;
    report.from = isWorkingFolder(source) ? 'folder' : 'snapshot';
    const table = isWorkingFolder(source)
      ? await folderTable(source, collection, model)
      : await snapshotTable(site, source, collection);
    report.derived = derive(table, model, collection);
  } catch (error) {
    report.problem = problemOf(error);
  }
  return report;
}

/** Checks the collections of `site`'s working tree; `only` names one collection. */
export async function inspectCollections(site: Site, only: string | null = null): Promise<CollectionInspection> {
  const inspection: CollectionInspection = {
    enabled: site.collections === true,
    site: null,
    codeProblem: null,
    collections: [],
  };
  try {
    inspection.site = collectionSiteOf(await workingTreeCollectionFiles(site.codeRoot));
  } catch (error) {
    inspection.codeProblem = problemOf(error);
    return inspection;
  }
  const collections = [...(inspection.site?.collections.values() ?? [])].sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const collection of collections) {
    if (only !== null && collection.name !== only) continue;
    inspection.collections.push(await inspectOne(site, inspection.site!, collection));
  }
  if (only !== null && inspection.collections.length === 0) {
    throw new CollectionProblem('COLLECTION_UNKNOWN', `the site code has no collections/${only}.json`);
  }
  return inspection;
}
