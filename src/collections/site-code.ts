// The models and collections of a site's code (docs/contracts/structured-content.md §2, §3): `models/<name>.json` and
// `collections/<name>.json`, read from a working tree or from a stored code release, parsed and checked together.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type CollectionSite,
  checkCollectionSite,
  parseCollection,
  parseModel,
  TabularError,
} from '@foliwake/tabular-core';

/** The two folders of site code that hold models and collections. */
export const COLLECTION_ROOTS = ['models', 'collections'] as const;

/** `models/<name>.json` or `collections/<name>.json`: one level, a JSON file. */
const COLLECTION_FILE = /^(models|collections)\/([^/]+)\.json$/;

/** The texts of a site's model and collection files, by release path (`models/event.json`). */
export type CollectionFiles = ReadonlyMap<string, string>;

/** True for a release path that is a model or collection file. */
export function isCollectionFile(relative: string): boolean {
  return COLLECTION_FILE.test(relative);
}

/** The models and collections, parsed and checked as one site; null when the code has none. */
export function collectionSiteOf(files: CollectionFiles): CollectionSite | null {
  if (files.size === 0) return null;
  const models = [];
  const collections = [];
  for (const [file, text] of [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const [, root, name] = COLLECTION_FILE.exec(file) ?? [];
    if (root === 'models') models.push(parseModel(name!, text));
    else if (root === 'collections') collections.push(parseCollection(name!, text));
  }
  return checkCollectionSite(models, collections);
}

async function jsonFilesOf(codeRoot: string, root: string): Promise<string[]> {
  try {
    const entries = await readdir(path.join(codeRoot, root), { withFileTypes: true });
    return entries.filter((e) => e.isFile() && !e.name.startsWith('.')).map((e) => `${root}/${e.name}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** The model and collection files of a working tree (what `code prepare` would capture). */
export async function workingTreeCollectionFiles(codeRoot: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const root of COLLECTION_ROOTS) {
    for (const file of await jsonFilesOf(codeRoot, root)) {
      if (isCollectionFile(file)) files.set(file, await readFile(path.join(codeRoot, file), 'utf8'));
    }
  }
  return files;
}

/** The model and collection files of a code release, from its listed files (`read` checks each digest). */
export async function releaseCollectionFiles(
  listed: readonly string[],
  read: (relative: string) => Promise<Uint8Array>,
): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const file of listed.filter(isCollectionFile).sort()) {
    files.set(file, new TextDecoder('utf-8', { fatal: true }).decode(await read(file)));
  }
  return files;
}

/** The message of a refusal of the files, or null when they parse and fit together. */
export function collectionFilesProblem(files: CollectionFiles): string | null {
  try {
    collectionSiteOf(files);
    return null;
  } catch (error) {
    if (error instanceof TabularError) return `${error.code}: ${error.message}`;
    throw error;
  }
}
