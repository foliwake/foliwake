// Which folders of documents one source sync reads (structured-content.md §5.7): those of the live code, of the
// working tree, of the code waiting in preview and of the prepared code a migration sync names.
import { JobFailure } from '../sources/job-errors.js';
import { documentCollections, documentRootOf } from './document-roots.js';
import type { DocumentReading } from './document-records.js';
import type { CollectionConfigs } from './requests.js';
import type { CodeCollections } from './site-code.js';

/** A collection that reads a root. `optional`: not of the live code, so what is wrong with it never stops a sync. */
export interface DocumentDefinition extends DocumentReading {
  optional: boolean;
}

export interface DocumentSyncPlan {
  roots: ReadonlyMap<string, DocumentDefinition[]>;
  rootOf: (relative: string) => string | null;
}

const keyOf = ({ collection, model, readers }: DocumentReading): string => JSON.stringify([collection, model, readers]);

/** The same collection in two codes is derived once, for the code that comes first. */
function hasDefinition(definitions: readonly DocumentDefinition[], reading: DocumentReading): boolean {
  const key = keyOf(reading);
  return definitions.some((each) => keyOf(each) === key);
}

function definitionsOf(site: CodeCollections | null | undefined, source: string): DocumentReading[] {
  const own = documentCollections(site ?? null).filter(({ from }) => from.source === source);
  return own.map((collection) => {
    return { collection, model: site!.models.get(collection.model)!, readers: site!.readers ?? null };
  });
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
    for (const reading of definitionsOf(site, source)) {
      const root = reading.collection.from.path;
      const definitions = roots.get(root) ?? [];
      if (!hasDefinition(definitions, reading)) definitions.push({ ...reading, optional });
      roots.set(root, definitions);
    }
  }
  if (roots.size === 0) return undefined;
  const paths = [...roots.keys()].sort();
  refuseOverlap(paths);
  return { roots, rootOf: documentRootOf(paths) };
}
