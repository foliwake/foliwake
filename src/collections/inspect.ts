// `foliwake collection check` and `show` (docs/contracts/structured-content.md §5.5): the models and collections of
// the working tree, each derived from its table as a sync would keep it. A working folder's table is read from the
// folder; any other source's from its selected snapshot. Nothing is written, nothing upstream is read.
import { type Collection, type Derived, derive, TabularError } from '@foliwake/tabular-core';

import type { Site } from '../sites/config.js';
import { refuseMarkedTable } from './access-marks.js';
import { type CodeCollections, workingTreeCollectionFiles, workingTreeCollections } from './site-code.js';
import { CollectionProblem, siteTables } from './table-source.js';

export { CollectionProblem };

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
  site: CodeCollections | null;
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

async function inspectOne(
  tables: ReturnType<typeof siteTables>,
  code: CodeCollections,
  collection: Collection,
): Promise<CollectionReport> {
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
    const model = code.models.get(collection.model)!;
    report.from = tables.from(collection);
    const table = await tables.read(collection, model, code.readers);
    refuseMarkedTable(table, model, collection, code.readers);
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
    inspection.site = await workingTreeCollections(site.codeRoot, await workingTreeCollectionFiles(site.codeRoot));
  } catch (error) {
    inspection.codeProblem = problemOf(error);
    return inspection;
  }
  const collections = [...(inspection.site?.collections.values() ?? [])].sort((a, b) => (a.name < b.name ? -1 : 1));
  const tables = siteTables(site);
  for (const collection of collections) {
    if (only !== null && collection.name !== only) continue;
    inspection.collections.push(await inspectOne(tables, inspection.site!, collection));
  }
  if (only !== null && inspection.collections.length === 0) {
    throw new CollectionProblem('COLLECTION_UNKNOWN', `the site code has no collections/${only}.json`);
  }
  return inspection;
}
