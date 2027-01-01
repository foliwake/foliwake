// What `foliwake dev` reads of a site with the setting `collections` (local-entities.ts): the entities, as `page
// check` reads them, and the files they come from, which dev polls. The model and collection files are listed at
// the top of `models/` and `collections/` only; the pictures by the bounded walk of code-pictures.ts; the tables a
// collection reads are found again when the metadata of those files changes, opening each source once, and at every
// poll while a file could not be read or a source folder was not there.
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import type { Site } from '../sites/config.js';
import { isWorkingFolder, sourceDir } from '../sources/snapshots.js';
import { openWorkingFolder } from '../sources/working-folder.js';
import { workingTreePictureFiles } from './code-pictures.js';
import { workingTreeEntities } from './local-entities.js';
import { type DocumentRoots, workingDocumentRoots } from './document-roots.js';
import type { PageEntities } from './page-entities.js';
import { COLLECTION_ROOTS, collectionSiteOf, isCollectionFile, workingTreeCollectionFiles } from './site-code.js';

/** What `foliwake dev` reads of a site with the setting `collections`. */
export interface DevCollections {
  documentRoots?(): Promise<DocumentRoots>;
  /** The working tree's entities now, as `page check` reads them; null for refused files. */
  entities(): Promise<PageEntities | null>;
  /** The absolute files the entities come from: models, collections, code pictures and the tables read. */
  files(): Promise<string[]>;
  /** Every file the entities depend on: `files()` and which snapshot of each synced source is selected. */
  inputs(): Promise<string[]>;
}

/** The selection files of the sources whose tables come from a snapshot; `source sync` rewrites them. */
function selectionFiles(site: Site): string[] {
  if (typeof site.stateDir !== 'string') return [];
  const synced = site.sources.filter((source) => !isWorkingFolder(source));
  return synced.map((source) => path.join(sourceDir(site, source.id), 'selected.json'));
}

/**
 * The collections of `foliwake dev`; null without the setting, so a site without it serves as before.
 * `contentFolder`: the folder given instead of the site's sources (`--content`); its tables are read and watched.
 */
export function devCollections(site: Site, contentFolder: string | null = null): DevCollections | null {
  if (site.collections !== true) return null;
  let known: Dependencies | null = null;
  const files = async (): Promise<string[]> => {
    const configs = await configFiles(site.codeRoot);
    const signature = await signatureOf(configs);
    const found =
      known?.signature === signature ? known : { signature, ...(await dependenciesOf(site, contentFolder)) };
    known = found.complete ? found : null; // an incomplete discovery is made again at the next poll
    const pictures = await workingTreePictureFiles(site.codeRoot, found.names);
    const absolute = pictures.map((file) => path.join(site.codeRoot, ...file.split('/')));
    return [...configs, ...absolute, ...found.tables];
  };
  const inputs = async (): Promise<string[]> => [...(await files()), ...selectionFiles(site)];
  return {
    entities: () => workingTreeEntities(site, contentFolder),
    documentRoots: () => workingDocumentRoots(site.codeRoot),
    files,
    inputs,
  };
}

/** The collections and the tables they read, as of the model and collection files with this signature. */
interface Dependencies {
  signature: string;
  names: string[];
  tables: string[];
  /** False when a file could not be read or a source folder was not there: not kept, found again next time. */
  complete: boolean;
}

/** The model and collection files: `models/<name>.json` and `collections/<name>.json`, not their subfolders. */
async function configFiles(codeRoot: string): Promise<string[]> {
  const files: string[] = [];
  for (const root of COLLECTION_ROOTS) {
    const entries = await readdir(path.join(codeRoot, root), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isFile() && isCollectionFile(`${root}/${entry.name}`))
        files.push(path.join(codeRoot, root, entry.name));
    }
  }
  return files.sort();
}

/** The files with their size and time: equal while none of them changed. */
async function signatureOf(files: readonly string[]): Promise<string> {
  const parts = [];
  for (const file of files) {
    const info = await stat(file).catch(() => null);
    parts.push(`${file}:${info?.size ?? '-'}:${info?.mtimeMs ?? '-'}`);
  }
  return parts.join('\n');
}

async function dependenciesOf(site: Site, contentFolder: string | null): Promise<Omit<Dependencies, 'signature'>> {
  let code;
  try {
    code = collectionSiteOf(await workingTreeCollectionFiles(site.codeRoot));
  } catch {
    // Refused or unreadable files (`collection check` says why): their own edits are still seen; tried again.
    return { names: [], tables: [], complete: false };
  }
  const collections = [...(code?.collections ?? [])];
  const folders = new Map<string, Promise<SourceFolder>>();
  const tables: string[] = [];
  let complete = true;
  for (const [, collection] of collections) {
    const { source, path: file } = collection.from;
    if (contentFolder !== null) {
      tables.push(path.join(contentFolder, file));
      continue;
    }
    if (!folders.has(source)) folders.set(source, folderOf(site, source));
    const { folder, available } = await folders.get(source)!;
    if (folder !== null) tables.push(path.join(folder, file)); // also while it is gone: its return is seen
    complete &&= available;
  }
  return { names: collections.map(([name]) => name), tables: [...new Set(tables)].sort(), complete };
}

/** Where a source's tables are: the folder of a working-folder source, also while it is gone; null for others. */
interface SourceFolder {
  folder: string | null;
  available: boolean;
}

async function folderOf(site: Site, sourceId: string): Promise<SourceFolder> {
  const source = site.sources.find((candidate) => candidate.id === sourceId);
  if (source === undefined || !isWorkingFolder(source)) return { folder: null, available: true };
  const root = source.settings.root;
  const folder = typeof root === 'string' && path.isAbsolute(root) ? root : null;
  const available = await openWorkingFolder(source).then(
    () => true,
    () => false,
  );
  return { folder, available };
}
