// Which folders of documents one source sync reads (structured-content.md §5.7): those of the live code, of the
// working tree, of the code waiting in preview and of the prepared code a migration sync names.
import type { Collection, CollectionSite, Model } from '@foliwake/tabular-core';

import { JobFailure } from '../sources/job-errors.js';
import { documentCollections, documentRootOf } from './document-roots.js';
import type { CollectionConfigs } from './requests.js';

/** A collection that reads a root. `optional`: not of the live code, so what is wrong with it never stops a sync. */
export interface DocumentDefinition {
  collection: Collection;
  model: Model;
  optional: boolean;
}

export interface DocumentSyncPlan {
  roots: ReadonlyMap<string, DocumentDefinition[]>;
  rootOf: (relative: string) => string | null;
}

/** The same collection in two codes is derived once, for the code that comes first. */
function hasDefinition(definitions: readonly DocumentDefinition[], collection: Collection, model: Model): boolean {
  const key = JSON.stringify([collection, model]);
  return definitions.some((each) => JSON.stringify([each.collection, each.model]) === key);
}

function definitionsOf(site: CollectionSite | null | undefined, source: string) {
  const own = documentCollections(site ?? null).filter(({ from }) => from.source === source);
  return own.map((collection) => ({ collection, model: site!.models.get(collection.model)! }));
}

function refuseOverlap(paths: readonly string[]): void {
  for (const root of paths) {
    const others = paths.filter((other) => other !== root);
    if (documentRootOf(others)(root) === null) continue;
    const message = `document collection roots overlap or differ only by case: ${root}`;
    throw new JobFailure('COLLECTION_CONFIG_INVALID', message, 'rejected');
  }
}

/** The plan of a sync of `source`; undefined when no code reads documents from it. */
export function planDocumentSync(configs: CollectionConfigs, source: string): DocumentSyncPlan | undefined {
  const roots = new Map<string, DocumentDefinition[]>();
  const codes = [
    { site: configs.live, optional: false },
    { site: configs.workingDocuments, optional: configs.live !== null },
    { site: configs.waiting, optional: true },
    { site: configs.prepared, optional: true },
  ];
  for (const { site, optional } of codes) {
    for (const { collection, model } of definitionsOf(site, source)) {
      const definitions = roots.get(collection.from.path) ?? [];
      if (!hasDefinition(definitions, collection, model)) definitions.push({ collection, model, optional });
      roots.set(collection.from.path, definitions);
    }
  }
  if (roots.size === 0) return undefined;
  const paths = [...roots.keys()].sort();
  refuseOverlap(paths);
  return { roots, rootOf: documentRootOf(paths) };
}
