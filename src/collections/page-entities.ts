// The entities pages are compiled with (structured-content.md §5.5, §6.0): for each collection of the compiling
// code, the version derived from its selected raw table under that code. "The current version of a collection under
// code C" is a calculation, not a stored head. A collection that cannot be derived is kept with its problem: only
// the pages that reference it fail, and they say why.
import {
  columnRequests,
  type LeaksSecret,
  type ModelField,
  type RawTable,
  type Collection,
  type CollectionSite,
  type Derived,
  derive,
  type EntityRow,
  type Model,
  TabularError,
} from '@foliwake/tabular-core';

import { scopeOfRow } from './entity-rows.js';
import { CollectionProblem, type CollectionTables } from './table-source.js';

/** A collection derived for the compiling code: its version and its entities by scope and key. */
export interface BoundCollection {
  kind: 'derived';
  name: string;
  model: Model;
  collection: Collection;
  derived: Derived;
  /** Scope → key → entity; empty for a keyless collection. */
  entities: ReadonlyMap<string, ReadonlyMap<string, EntityRow>>;
}

/** A collection whose version cannot be derived now. The message names files, rows and columns, never a value. */
export interface UnavailableCollection {
  kind: 'unavailable';
  name: string;
  code: string;
  message: string;
}

/** A collection a compilation knows by name only (a sync): its references are neither resolved nor reported. */
export interface UnresolvedCollection {
  kind: 'unresolved';
  name: string;
}

export type PageCollection = BoundCollection | UnavailableCollection | UnresolvedCollection;

/** What pages resolve entity references against. */
export interface PageEntities {
  collections: ReadonlyMap<string, PageCollection>;
  /** The site's default language: the fallback of a localized value. */
  defaultLanguage: string;
}

function entitiesOf(model: Model, collection: Collection, derived: Derived) {
  const byScope = new Map<string, Map<string, EntityRow>>();
  if (model.key === null) return byScope;
  const rows = derived.version.blobs.rows as unknown as EntityRow[];
  for (const row of rows) {
    const scope = scopeOfRow(collection, row);
    if (!byScope.has(scope)) byScope.set(scope, new Map());
    byScope.get(scope)!.set(row[model.key] as string, row);
  }
  return byScope;
}

/**
 * A collection that cannot be derived, from a known domain error only: its messages name files, rows and columns
 * (table-source.ts translates every other failure). Anything else is a fault and stops the compilation.
 */
function unavailable(name: string, error: unknown): UnavailableCollection {
  if (!(error instanceof TabularError) && !(error instanceof CollectionProblem)) throw error;
  return { kind: 'unavailable', name, code: error.code, message: error.message };
}

/** The columns of a table that public fields read: their cells can reach a visitor (P6). */
function publicColumns(table: RawTable, model: Model, collection: Collection): Array<[number, string]> {
  const requests = columnRequests(model, collection);
  const reads = (column: string) => (field: ModelField, i: number) => {
    const { column: own, localized } = requests[i]!;
    return field.public && (column === own || (localized && column.startsWith(`${own}.`)));
  };
  return table.columns.flatMap((column, index): Array<[number, string]> => {
    const field = model.fields.find(reads(column));
    return field === undefined ? [] : [[index, field.name]];
  });
}

/**
 * P6, before any page renders a value: a cell of a public field's column that holds one of the site's credential
 * values refuses the collection, naming the row and the field, never the value. Every row is checked, also one that
 * `rows.when` leaves out: the check is about the table, and it is cheap.
 */
function checkSecrets(table: RawTable, model: Model, collection: Collection, leaksSecret: LeaksSecret | null): void {
  if (leaksSecret === null) return;
  const columns = publicColumns(table, model, collection);
  for (const row of table.rows) {
    for (const [index, field] of columns) {
      const cell = row.cells[index];
      if (typeof cell !== 'string' || !leaksSecret(cell)) continue;
      const where = `${collection.from.source}:${collection.from.path} row ${row.at}, field "${field}"`;
      throw new CollectionProblem('COLLECTION_SECRET', `${where} holds a credential value of the site`);
    }
  }
}

async function pageCollection(
  tables: CollectionTables,
  model: Model,
  collection: Collection,
  leaksSecret: LeaksSecret | null,
): Promise<PageCollection> {
  try {
    const table = await tables.read(collection, model);
    checkSecrets(table, model, collection, leaksSecret);
    const derived = derive(table, model, collection);
    const entities = entitiesOf(model, collection, derived);
    return { kind: 'derived', name: collection.name, model, collection, derived, entities };
  } catch (error) {
    return unavailable(collection.name, error);
  }
}

/**
 * The entities of the compiling code's collections; null when the code has none. `leaksSecret`: P6 against the
 * site's credential values (null: none to check, a site without credentials).
 */
export async function loadPageEntities(
  site: CollectionSite | null,
  tables: CollectionTables,
  defaultLanguage: string,
  leaksSecret: LeaksSecret | null = null,
): Promise<PageEntities | null> {
  if (site === null || site.collections.size === 0) return null;
  const collections = new Map<string, PageCollection>();
  for (const collection of [...site.collections.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const model = site.models.get(collection.model)!;
    collections.set(collection.name, await pageCollection(tables, model, collection, leaksSecret));
  }
  return { collections, defaultLanguage };
}

function versionOf(item: PageCollection): string {
  if (item.kind === 'derived') return item.derived.version.id;
  return item.kind === 'unavailable' ? `unavailable:${item.code}:${item.message}` : 'unresolved';
}

/**
 * The collections of a code by name only, for a compilation that reads no table (a sync checks its pages against
 * the live code): references to them are left as they are, neither resolved nor reported.
 */
export function unresolvedEntities(site: CollectionSite | null): PageEntities | null {
  if (site === null || site.collections.size === 0) return null;
  const names = [...site.collections.keys()].sort();
  const collections = new Map<string, PageCollection>(names.map((name) => [name, { kind: 'unresolved', name }]));
  return { collections, defaultLanguage: 'en' };
}

/** Collection → the ID of its current version, for every derived collection: what a page cache depends on. */
export function currentVersions(entities: PageEntities | null): Record<string, string> | null {
  if (entities === null) return null;
  const versions: Record<string, string> = {};
  for (const [name, item] of entities.collections) {
    versions[name] = versionOf(item);
  }
  return versions;
}
