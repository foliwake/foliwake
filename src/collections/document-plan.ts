// Which folders of documents one source sync reads (structured-content.md §5.7): those of the live code, of the
// prepared code a migration sync names, of the code waiting in preview and of the working tree. A folder that only
// other code than live names is private only while nothing of live is in it: otherwise the sync would lose that, so the
// folder stays ordinary content, and what the other code misses is a warning for it.
import { JobFailure } from '../sources/job-errors.js';
import { documentCollections, documentRootOf } from './document-roots.js';
import type { DocumentReading } from './document-records.js';
import type { CollectionConfigs } from './requests.js';
import type { CodeCollections } from './site-code.js';

/** A collection that reads a root. `optional`: not of the live code, so what is wrong with it never stops a sync. */
export interface DocumentDefinition extends DocumentReading {
  optional: boolean;
}

/** Why a root of other code than live is not read. */
export interface DocumentRootProblem {
  root: string;
  message: string;
}

export interface DocumentSyncPlan {
  /** Root → what reads it; the roots of live code come first. */
  roots: ReadonlyMap<string, DocumentDefinition[]>;
  rootOf: (relative: string) => string | null;
  /** The roots of other code that are left out. */
  problems: readonly DocumentRootProblem[];
}

/** What live has in the source: a folder that holds any of it is not taken away for other code. */
export interface LiveInputs {
  /** The tables that live code reads. */
  tables: readonly string[];
  /** The pages and media of the selected snapshot. */
  files: readonly string[];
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

/** The definitions of the codes, in the order in which they get a folder; the one that decides comes first. */
function definitionsInOrder(configs: CollectionConfigs, source: string): DocumentDefinition[] {
  const { live, prepared, waiting, workingDocuments: working } = configs;
  const isFirst = live === null;
  const others = isFirst ? [prepared, waiting] : [prepared, waiting, working];
  const deciding = definitionsOf(isFirst ? working : live, source).map((each) => ({ ...each, optional: false }));
  const optional = others.flatMap((site) => definitionsOf(site, source));
  return [...deciding, ...optional.map((each) => ({ ...each, optional: true }))];
}

const isIn = (root: string) => {
  const rootOf = documentRootOf([root]);
  return (path: string): boolean => rootOf(path) !== null;
};

/** Why other code cannot have `root`, beside the roots that are taken; null: it can. */
function conflictOf(root: string, taken: Iterable<string>, live: LiveInputs): string | null {
  const isInside = isIn(root);
  const overlapping = [...taken].find((other) => isInside(other) || isIn(other)(root));
  if (overlapping !== undefined) return `it overlaps the folder ${overlapping} of another collection of documents`;
  const table = live.tables.find(isInside);
  if (table !== undefined) return `the table ${table} in it is read by live code`;
  const files = live.files.filter(isInside).length;
  return files === 0 ? null : `${files} file(s) in it are pages or media of the selected content`;
}

const leftOut = (root: string, { collection }: DocumentReading, why: string): DocumentRootProblem => ({
  root,
  message:
    `collection "${collection.name}" of code that is not live: the folder ${root} is not read as documents, because ` +
    `${why}. Keep the documents in a folder of their own, or release what uses this one first`,
});

/** The plan of a sync of `source`; undefined when no code reads documents from it. */
export function planDocumentSync(
  configs: CollectionConfigs,
  source: string,
  live: LiveInputs,
): DocumentSyncPlan | undefined {
  const roots = new Map<string, DocumentDefinition[]>();
  const problems: DocumentRootProblem[] = [];
  for (const definition of definitionsInOrder(configs, source)) {
    const root = definition.collection.from.path;
    const known = roots.get(root);
    if (known !== undefined) {
      if (!hasDefinition(known, definition)) known.push(definition);
      continue;
    }
    const why = definition.optional ? conflictOf(root, roots.keys(), live) : null;
    if (why === null) roots.set(root, [definition]);
    else problems.push(leftOut(root, definition, why));
  }
  if (roots.size === 0 && problems.length === 0) return undefined;
  return { roots, rootOf: documentRootOf([...roots.keys()]), problems };
}

/** Whether live code reads documents, so that a sync of named items must list the whole source. */
export const hasLiveRoot = (plan: DocumentSyncPlan | undefined): boolean =>
  [...(plan?.roots.values() ?? [])].flat().some((definition) => !definition.optional);

/**
 * The plan for a connector that reads no documents. Live code that needs them stops the sync; the folders of other code
 * are left out.
 */
export function planWithoutDocuments(plan: DocumentSyncPlan, plugin: string): DocumentSyncPlan {
  const unable = `plugin "${plugin}" reads no documents of collections`;
  const definitions = [...plan.roots].flatMap(([root, [first]]) => ({ root, first: first! }));
  if (definitions.some(({ first }) => !first.optional)) {
    throw new JobFailure('COLLECTION_DOCUMENTS_UNSUPPORTED', unable, 'rejected');
  }
  const problems = [...plan.problems, ...definitions.map(({ root, first }) => leftOut(root, first, unable))];
  return { roots: new Map(), rootOf: () => null, problems };
}
