// The models and collections of a site's code (docs/contracts/structured-content.md §2, §3): `models/<name>.json` and
// `collections/<name>.json`, read from a working tree or from a stored code release, parsed and checked together.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  CODE_PICTURE_EXTENSIONS,
  type CollectionSite,
  checkCollectionSite,
  extensionOf,
  isRelativeFilePath,
  parseCollection,
  tableFormatOf,
  parseModel,
  TabularError,
} from '@foliwake/tabular-core';
import type { ReadersSetting } from '@foliwake/release-formats/readers-setting';
import { parseSiteConfig, SITE_FILE } from '@foliwake/release-formats/site-config';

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

/** `collections/<name>/<path>`: a picture of the collection `<name>` shipped with site code (`"from": "code"`). */
const PICTURE_FILE = /^collections\/([a-z][a-z0-9-]{0,31})\/(.+)$/;

/** The collection and the value a code picture is named by, or null for any other release path. */
export function codePictureOf(relative: string): { collection: string; value: string } | null {
  const [, collection, value] = PICTURE_FILE.exec(relative) ?? [];
  if (collection === undefined || value === undefined || !isRelativeFilePath(value)) return null;
  return CODE_PICTURE_EXTENSIONS.includes(extensionOf(value)) ? { collection, value } : null;
}

/** True for a release path that is a picture of a collection shipped with site code. */
export function isCodePicture(relative: string): boolean {
  return codePictureOf(relative) !== null;
}

/** The release path of a code picture: the value of a `file` field under `collections/<collection>/`. */
export function codePicturePath(collection: string, value: string): string {
  return `collections/${collection}/${value}`;
}

/** The collections of a code with the `readers` of its site.yaml: their texts can have no mark of a closed block. */
export interface CodeCollections extends CollectionSite {
  readers: ReadersSetting | null;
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

/** The `readers` of a working tree's site.yaml; null without one, and with a file that cannot be read as settings. */
async function workingTreeReaders(codeRoot: string): Promise<ReadersSetting | null> {
  const bytes = await readFile(path.join(codeRoot, SITE_FILE)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  return bytes === null ? null : (parseSiteConfig(bytes).config?.readers ?? null);
}

/** The collections of a working tree, from its `files`; null when it has none. */
export async function workingTreeCollections(
  codeRoot: string,
  files: CollectionFiles,
): Promise<CodeCollections | null> {
  const site = collectionSiteOf(files);
  return site === null ? null : { ...site, readers: await workingTreeReaders(codeRoot) };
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
export function checkedCollectionSite(files: CollectionFiles): { site: CollectionSite | null } | { problem: string } {
  try {
    return { site: collectionSiteOf(files) };
  } catch (error) {
    if (error instanceof TabularError) return { problem: `${error.code}: ${error.message}` };
    throw error;
  }
}

/**
 * The table files the working tree's collections read from the source `sourceId` (`from.path` of a `.csv`, `.json`
 * or `.jsonl` file): what a push of that source's folder carries inline, never as a pointer (folder-assets.ts).
 */
export async function collectionTablePaths(codeRoot: string, sourceId: string): Promise<string[]> {
  const site = collectionSiteOf(await workingTreeCollectionFiles(codeRoot));
  const paths = [...(site?.collections.values() ?? [])]
    .filter(
      (collection) =>
        !collection.from.documents &&
        collection.from.source === sourceId &&
        tableFormatOf(collection.from.path) !== null,
    )
    .map((collection) => collection.from.path);
  return [...new Set(paths)].sort();
}
