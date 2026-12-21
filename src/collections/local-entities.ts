// Entities where no publisher compiles pages (structured-content.md §6.0): `page check` resolves references to the
// collections of the working tree against their tables, as a preview would; a sync, which reads the live code and
// renders nothing anyone sees, knows the live code's collections by name only, so a link to one is not a bad scheme.
// Both only on a site with the setting `collections`; otherwise nothing changes. `foliwake dev` reads them as `page
// check` does, again for every rebuild, and watches the files they come from.
import { readdir } from 'node:fs/promises';
import path from 'node:path';

import { SHELL_LANG } from '@foliwake/release-formats/constants';

import type { PageReferences } from '../content/reference-resolve.js';
import type { Site } from '../sites/config.js';
import type { Store } from '../store/types.js';
import { readCodeCollections } from './code-configs.js';
import { workingTreePictures } from './code-pictures.js';
import { loadPageEntities, type PageEntities, unresolvedEntities } from './page-entities.js';
import {
  COLLECTION_ROOTS,
  collectionSiteOf,
  isCodePicture,
  isCollectionFile,
  workingTreeCollectionFiles,
} from './site-code.js';
import { siteReading } from './reading.js';
import { isWorkingFolder } from '../sources/snapshots.js';
import { openWorkingFolder } from '../sources/working-folder.js';

/** The references of a compilation with these entities; unchanged without any. */
export function withEntities<T extends PageReferences>(references: T, entities: PageEntities | null): T {
  return entities === null ? references : { ...references, entities };
}

/** The entities of the working tree's collections; null without the setting, without collections, or refused ones. */
export async function workingTreeEntities(site: Site): Promise<PageEntities | null> {
  if (site.collections !== true) return null;
  try {
    const code = collectionSiteOf(await workingTreeCollectionFiles(site.codeRoot));
    const reading = siteReading(site);
    const pictures = code === null ? null : await workingTreePictures(site.codeRoot, code.collections.keys());
    return await loadPageEntities(code, reading.tables(null), SHELL_LANG, await reading.secrets(), pictures);
  } catch {
    return null; // `collection check` says why the files are refused
  }
}

/** What `foliwake dev` reads of a site with the setting `collections`. */
export interface DevCollections {
  /** The working tree's entities now, as `page check` reads them; null for refused files. */
  entities(): Promise<PageEntities | null>;
  /** The absolute files the entities come from: models, collections, code pictures and working folders' tables. */
  files(): Promise<string[]>;
}

/** The collections of `foliwake dev`; null without the setting, so a site without it serves as before. */
export function devCollections(site: Site): DevCollections | null {
  if (site.collections !== true) return null;
  return {
    entities: () => workingTreeEntities(site),
    files: async () => [...(await codeFiles(site.codeRoot)), ...(await folderTableFiles(site))],
  };
}

/** The model and collection files and the code pictures under `models/` and `collections/`. */
async function codeFiles(codeRoot: string): Promise<string[]> {
  const files: string[] = [];
  for (const root of COLLECTION_ROOTS) {
    const entries = await readdir(path.join(codeRoot, root), { recursive: true, withFileTypes: true }).catch(() => []);
    for (const entry of entries.filter((e) => e.isFile())) {
      const absolute = path.join(entry.parentPath, entry.name);
      const relative = path.relative(codeRoot, absolute).split(path.sep).join('/');
      if (isCollectionFile(relative) || isCodePicture(relative)) files.push(absolute);
    }
  }
  return files.sort();
}

/** The tables the collections read from working folders; none while the collection files are refused. */
async function folderTableFiles(site: Site): Promise<string[]> {
  let code;
  try {
    code = collectionSiteOf(await workingTreeCollectionFiles(site.codeRoot));
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const collection of code?.collections.values() ?? []) {
    const source = site.sources.find((candidate) => candidate.id === collection.from.source);
    if (source === undefined || !isWorkingFolder(source)) continue;
    const folder = await openWorkingFolder(source).catch(() => null);
    if (folder !== null) files.push(path.join(folder, collection.from.path));
  }
  return [...new Set(files)].sort();
}

/** A code's collections by name, for a sync; null when it has none or they cannot be read. */
export async function codeCollectionNames(store: Pick<Store, 'get'>, codeRelease: string) {
  try {
    return unresolvedEntities(await readCodeCollections(store, codeRelease as `cd_${string}`));
  } catch {
    return null;
  }
}
