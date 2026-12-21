// What `foliwake dev` reads of a site with the setting `collections` (local-entities.ts): the entities, as `page
// check` reads them, and the files they come from, which dev polls. The model and collection files are listed at
// the top of `models/` and `collections/` only; the pictures by the bounded walk of code-pictures.ts; the tables a
// collection reads are found again only when the metadata of those files changes, opening each source once.
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import type { Site } from '../sites/config.js';
import { isWorkingFolder } from '../sources/snapshots.js';
import { openWorkingFolder } from '../sources/working-folder.js';
import { workingTreePictureFiles } from './code-pictures.js';
import { workingTreeEntities } from './local-entities.js';
import type { PageEntities } from './page-entities.js';
import { COLLECTION_ROOTS, collectionSiteOf, isCollectionFile, workingTreeCollectionFiles } from './site-code.js';

/** What `foliwake dev` reads of a site with the setting `collections`. */
export interface DevCollections {
  /** The working tree's entities now, as `page check` reads them; null for refused files. */
  entities(): Promise<PageEntities | null>;
  /** The absolute files the entities come from: models, collections, code pictures and the tables read. */
  files(): Promise<string[]>;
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
    if (known?.signature !== signature) known = { signature, ...(await dependenciesOf(site, contentFolder)) };
    const pictures = await workingTreePictureFiles(site.codeRoot, known.names);
    const absolute = pictures.map((file) => path.join(site.codeRoot, ...file.split('/')));
    return [...configs, ...absolute, ...known.tables];
  };
  return { entities: () => workingTreeEntities(site, contentFolder), files };
}

/** The collections and the tables they read, as of the model and collection files with this signature. */
interface Dependencies {
  signature: string;
  names: string[];
  tables: string[];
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
    return { names: [], tables: [] }; // refused files: `collection check` says why; their edits are still seen
  }
  const collections = [...(code?.collections ?? [])];
  const folders = new Map<string, Promise<string | null>>();
  const tables: string[] = [];
  for (const [, collection] of collections) {
    const { source, path: file } = collection.from;
    if (contentFolder !== null) {
      tables.push(path.join(contentFolder, file));
      continue;
    }
    if (!folders.has(source)) folders.set(source, folderOf(site, source));
    const folder = await folders.get(source)!;
    if (folder !== null) tables.push(path.join(folder, file));
  }
  return { names: collections.map(([name]) => name), tables: [...new Set(tables)].sort() };
}

/** The folder of a working-folder source; null for another source, an unknown one or a folder that is gone. */
async function folderOf(site: Site, sourceId: string): Promise<string | null> {
  const source = site.sources.find((candidate) => candidate.id === sourceId);
  if (source === undefined || !isWorkingFolder(source)) return null;
  return openWorkingFolder(source).catch(() => null);
}
