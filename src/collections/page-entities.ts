// The entities pages are compiled with (structured-content.md §5.5, §6.0): for each collection of the compiling
// code, the version derived from its selected raw table under that code. "The current version of a collection under
// code C" is a calculation, not a stored head. A collection that cannot be derived is kept with its problem: only
// the pages that reference it fail, and they say why.
import {
  type LeaksSecret,
  publicTexts,
  type RawTable,
  type Collection,
  type CollectionSite,
  type CollectionVersion,
  type Derived,
  type Digest,
  derive,
  type EntityRow,
  type Model,
  TabularError,
} from '@foliwake/tabular-core';

import { refuseMarkedTable } from './access-marks.js';
import { scopeOfRow } from './entity-rows.js';
import type { CodeCollections } from './site-code.js';
import { CollectionProblem, type CollectionTables } from './table-source.js';

/** A collection version a page can be built from, for the compiling code: its version and entities by scope and key. */
export interface BoundCollection {
  kind: 'derived';
  name: string;
  model: Model;
  collection: Collection;
  version: CollectionVersion;
  /** The digest of the compiling code's mapping (the reviewed one, for a version read back from the store). */
  mapping: Digest;
  /** The derivation that made the version now, to be stored; null: read back from the store, where it is. */
  derived: Derived | null;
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

/** The pictures the compiling code ships for its collections (`"from": "code"`), by release path. */
export interface CodePictures {
  /** The SHA-256 of the picture's bytes; null when the code has no such file. */
  digest(releasePath: string): `sha256:${string}` | null;
  /** Where a page shows it from. */
  url(releasePath: string): string;
}

/** What pages resolve entity references against. */
export interface PageEntities {
  collections: ReadonlyMap<string, PageCollection>;
  /** The site's default language: the fallback of a localized value. */
  defaultLanguage: string;
  /** The compiling code's pictures of collections; absent or null: none. */
  pictures?: CodePictures | null;
}

/** Scope → key → entity of a version's rows; empty for a keyless collection. */
export function entitiesOf(model: Model, collection: Collection, version: CollectionVersion) {
  const byScope = new Map<string, Map<string, EntityRow>>();
  if (model.key === null) return byScope;
  const rows = version.blobs.rows as unknown as EntityRow[];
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

/**
 * P6, before any page renders a value: a text of a public field's value (decoded and normalized as a version holds
 * it, recursively, member names of a `json` value included, only the listed members of one with `paths`) that holds
 * one of the site's credential values refuses the collection, naming the row and the field, never the value. Every
 * row is checked, also one that `rows.when` leaves out.
 */
function checkSecrets(table: RawTable, model: Model, collection: Collection, leaksSecret: LeaksSecret | null): void {
  if (leaksSecret === null) return;
  const { source, path } = collection.from;
  for (const { at, field, texts } of publicTexts(table, model, collection, path)) {
    if (!texts.some((text) => leaksSecret(text))) continue;
    throw new CollectionProblem(
      'COLLECTION_SECRET',
      `${source}:${path} row ${at}, field "${field}" holds a credential value of the site`,
    );
  }
}

async function pageCollection(
  tables: CollectionTables,
  site: CodeCollections,
  collection: Collection,
  leaksSecret: LeaksSecret | null,
): Promise<PageCollection> {
  const { readers } = site;
  const model = site.models.get(collection.model)!;
  try {
    const table = await tables.read(collection, model, readers);
    checkSecrets(table, model, collection, leaksSecret);
    refuseMarkedTable(table, model, collection, readers);
    const derived = derive(table, model, collection);
    const { version, mapping } = derived;
    const entities = entitiesOf(model, collection, version);
    return { kind: 'derived', name: collection.name, model, collection, version, mapping, derived, entities };
  } catch (error) {
    return unavailable(collection.name, error);
  }
}

/**
 * The entities of the compiling code's collections; null when the code has none. `leaksSecret`: P6 against the
 * site's credential values (null: none to check, a site without credentials); `pictures`: the code's pictures.
 */
export async function loadPageEntities(
  site: CodeCollections | null,
  tables: CollectionTables,
  defaultLanguage: string,
  leaksSecret: LeaksSecret | null = null,
  pictures: CodePictures | null = null,
): Promise<PageEntities | null> {
  if (site === null || site.collections.size === 0) return null;
  const collections = new Map<string, PageCollection>();
  for (const collection of [...site.collections.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    collections.set(collection.name, await pageCollection(tables, site, collection, leaksSecret));
  }
  return { collections, defaultLanguage, pictures };
}

/**
 * The entities with the collections that pages were bound to and the compiling code no longer has: a reference to
 * one is an error on its page (COLLECTION_REMOVED), never plain code (structured-content.md §6.8). Null when there
 * are neither.
 */
export function withRemoved(
  entities: PageEntities | null,
  removed: readonly string[],
  defaultLanguage: string,
): PageEntities | null {
  if (removed.length === 0) return entities;
  const collections = new Map(entities?.collections ?? []);
  const message = 'the site code no longer has this collection';
  for (const name of removed) collections.set(name, { kind: 'unavailable', name, code: 'COLLECTION_REMOVED', message });
  return { defaultLanguage, ...entities, collections };
}

function versionOf(item: PageCollection): string {
  if (item.kind === 'derived') return item.version.id;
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
