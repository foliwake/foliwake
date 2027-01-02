// The folders a site's code reads collections from (`from.documents`): private in every way content is opened. A page
// mapper leaves them out before pages are checked or given an ID; what cannot be kept private is refused: a site
// without the setting `collections`, a declared folder that is not there, a snapshot that holds its files as pages.
import { readdir } from 'node:fs/promises';
import path from 'node:path';

import { type Collection, type CollectionSite, TabularError } from '@foliwake/tabular-core';

import type { PageMapper } from '../content/page-mapping.js';
import { FolderNames } from '../shared/folder-names.js';
import type { Site } from '../sites/config-types.js';
import { exactFolder } from '../sources/local-markdown/entries.js';
import { type EngineSourceCode, SourceError } from '../sources/source-error.js';
import type { SnapshotManifest } from '../sources/snapshot-manifest.js';
import { type CodeCollections, workingTreeCollectionFiles, workingTreeCollections } from './site-code.js';

/** A refusal that names no folder of this computer, so that every answer may show it. */
const refused = (code: EngineSourceCode, message: string) => new SourceError(code, message, message);

/** Source ID → the roots its document collections read. */
export type DocumentRoots = ReadonlyMap<string, readonly string[]>;

/** The collections of a code that read documents. */
export function documentCollections(site: CollectionSite | null): Collection[] {
  return [...(site?.collections.values() ?? [])].filter((collection) => collection.from.documents !== undefined);
}

export function documentRoots(site: CollectionSite | null): DocumentRoots {
  const roots = new Map<string, string[]>();
  for (const { from } of documentCollections(site))
    roots.set(from.source, [...(roots.get(from.source) ?? []), from.path]);
  return roots;
}

/** Why a site cannot use this code: without the setting nothing reads the documents, and nothing keeps them private. */
export function documentsOffProblem(site: CollectionSite | null, enabled: boolean): string | null {
  const names = documentCollections(site).map(({ name }) => `collections/${name}.json`);
  if (enabled || names.length === 0) return null;
  return (
    `${names.join(', ')} read${names.length === 1 ? 's' : ''} private documents, and the site does not have the ` +
    'setting "collections": add `collections: {}` to the site, or remove "from.documents"'
  );
}

/** Whether a collection file may declare documents: also one that cannot be read as JSON and names them. */
function mayDeclareDocuments(text: string): boolean {
  try {
    const { from } = JSON.parse(text) as { from?: unknown };
    return typeof from === 'object' && from !== null && 'documents' in from;
  } catch {
    return text.includes('documents');
  }
}

/**
 * The collections of a working tree whose code declares documents, else null: then the files are not even checked, so
 * a site without documents opens its content as before.
 */
export async function workingDocumentSite(codeRoot: string): Promise<CodeCollections | null> {
  const files = await workingTreeCollectionFiles(codeRoot);
  const declared = [...files].some(([file, text]) => file.startsWith('collections/') && mayDeclareDocuments(text));
  return declared ? workingTreeCollections(codeRoot, files) : null;
}

type DocumentSite = Pick<Site, 'codeRoot' | 'sources' | 'collections'>;

/** The collections of the site's working tree that read documents; refuses what the site cannot keep private. */
export async function siteDocuments(site: DocumentSite): Promise<CollectionSite | null> {
  const code = await workingDocumentSite(site.codeRoot).catch((error: unknown) => {
    if (!(error instanceof TabularError)) throw error;
    throw refused('COLLECTION_CONFIG_INVALID', error.message);
  });
  const problem = documentsOffProblem(code, site.collections === true);
  if (problem !== null) throw refused('COLLECTION_DOCUMENTS_OFF', problem);
  const known = new Set(site.sources.map(({ id }) => id));
  const lost = documentCollections(code).find(({ from }) => !known.has(from.source));
  if (lost === undefined) return code;
  throw refused(
    'COLLECTION_SOURCE_UNKNOWN',
    `collections/${lost.name}.json reads documents of "${lost.from.source}", and the site has no such source`,
  );
}

/** The roots of the site's working tree, for whoever opens its content (siteDocuments says what is refused). */
export async function siteDocumentRoots(site: DocumentSite): Promise<DocumentRoots> {
  return documentRoots(await siteDocuments(site));
}

/** The roots of a working tree while it is edited: a file that cannot be read keeps the roots read before. */
export function editedDocumentRoots(codeRoot: string): () => Promise<DocumentRoots> {
  let last: DocumentRoots = new Map();
  return async () => {
    last = await workingDocumentSite(codeRoot).then(documentRoots, () => last);
    return last;
  };
}

/** One source has bare paths. In a combined folder each path begins with its source ID. */
export function documentRootsBelow(roots: DocumentRoots, sourceRoots: readonly string[] | null): string[] {
  if (sourceRoots === null) return [...roots.values()].flat();
  return sourceRoots.flatMap((source) => (roots.get(source) ?? []).map((root) => `${source}/${root}`));
}

/** The roots are matched case-insensitively for exclusion and exactly for document reads. */
export function documentRootOf(roots: readonly string[]): (path: string) => string | null {
  const folded = roots.map((root) => [root, root.toLowerCase()] as const);
  return (relative) => {
    const candidate = relative.toLowerCase();
    return folded.find(([, root]) => candidate === root || candidate.startsWith(`${root}/`))?.[0] ?? null;
  };
}

/** The entire occupied root is private, regardless of a file's contents or any other page mapping. */
export function reserveDocumentPages(mapper: PageMapper | null, roots: readonly string[]): PageMapper | null {
  if (!roots.length) return mapper;
  const reserved = documentRootOf(roots);
  return (path) => {
    if (reserved(path)) return { kind: 'ignore', rule: 'document collection root' };
    return mapper?.(path) ?? null;
  };
}

/** Reserves the document subtrees as they are laid out in a combined content root. */
export function reservePlacedDocumentPages(
  mapper: PageMapper | null,
  roots: DocumentRoots | undefined,
  sources: readonly { id: string }[],
): PageMapper | null {
  const placed = sources.map(({ id }) => id);
  return reserveDocumentPages(mapper, documentRootsBelow(roots ?? new Map(), placed));
}

const missingRoot = (root: string): string =>
  `there is no folder ${root}, spelled exactly so, for a collection that reads its documents; create it, or correct ` +
  '"from.path" (a folder under another name would be published as pages)';

const emptyRoot = (root: string): string =>
  `the folder ${root} holds no record of a collection, a folder with a Markdown document; add one, or correct ` +
  '"from.path" (the documents in another folder would be published as pages)';

/** `<record>/<language>.md`, below a root. */
const RECORD_DOCUMENT = /^[^/.][^/]*\/[^/.][^/]*\.md$/;

/** Whether a folder has one record at least; the first is enough. */
async function hasRecord(folder: string): Promise<boolean> {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const names = await readdir(path.join(folder, entry.name));
    if (names.some((name) => RECORD_DOCUMENT.test(`${entry.name}/${name}`))) return true;
  }
  return false;
}

/**
 * Refuses a folder that lacks a declared root, or has one without a record: where it names another folder than the one
 * of the documents, these would stay among the pages.
 */
export async function checkFolderDocumentRoots(folder: string, roots: readonly string[]): Promise<void> {
  const place = { root: folder, names: new FolderNames() };
  for (const root of roots) {
    if (!(await exactFolder(place, root))) throw refused('COLLECTION_DOCUMENTS_MISSING', missingRoot(root));
    if (await hasRecord(path.join(folder, ...root.split('/')))) continue;
    throw refused('COLLECTION_DOCUMENTS_MISSING', emptyRoot(root));
  }
}

/** Refuses a snapshot taken before a root was declared, or without a record of it: its files may be there as pages. */
export function checkSnapshotDocumentRoots(
  source: string,
  manifest: Pick<SnapshotManifest, 'files' | 'collection_documents'>,
  roots: readonly string[],
): void {
  if (!roots.length) return;
  const kept = manifest.collection_documents ?? {};
  const isKept = (root: string) => Object.keys(kept[root] ?? {}).some((name) => RECORD_DOCUMENT.test(name));
  const missing = roots.find((root) => !isKept(root));
  const isPublic = Object.keys(manifest.files).some(documentRootOf(roots));
  if (missing === undefined && !isPublic) return;
  const what =
    missing === undefined
      ? 'has files of a collection of documents among its pages'
      : `does not hold the documents of ${missing}`;
  throw refused(
    'COLLECTION_NEEDS_SYNC',
    `the selected snapshot of "${source}" ${what}: sync the source (with new code: \`foliwake source sync --code\`)`,
  );
}

/** The page mapper of a folder that stands in for the site's sources: every root belongs to it. */
export async function documentFolderMapper(site: DocumentSite, folder: string): Promise<PageMapper | null> {
  const roots = documentRootsBelow(await siteDocumentRoots(site), null);
  await checkFolderDocumentRoots(folder, roots);
  return reserveDocumentPages(null, roots);
}
