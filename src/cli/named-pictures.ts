// Where the working files of a project name items of the media catalog (docs/contracts/media-catalog.md §6.2), for the
// commands of the open CLI that ask who shows a picture. It reads the pages of the sources that are folders on this
// computer, wherever they are, and asks nobody what a name means. What it does not read it names: a source whose pages
// are elsewhere, a page or a part of one that cannot be read.
import path from 'node:path';

import { ASSET_SCHEME } from '../content/page-assets.js';
import { type PageAssetNames, pageAssetNames } from '../content/page-asset-names.js';
import type { PageMapper } from '../content/page-mapping.js';
import { type SourceRead, readSource } from '../content/page-source.js';
import { readSiteCode } from '../content/site-code.js';
import type { Site } from '../sites/config.js';
import { type SourceConfig, SourceError } from '../sources/config.js';
import { markdownFiles } from '../sources/content-root.js';
import { LOCAL_MARKDOWN_ID } from '../sources/local-markdown/index.js';
import { pageMapperOf } from '../sources/mappings.js';
import { openWorkingFolder } from '../sources/working-folder.js';
import { loadProject } from './config-file.js';
import { siteOnServer } from './site-on-server.js';

export interface NamedPicturesOptions {
  /** `--config`; undefined: the project of this folder, as every local command chooses it. */
  config: string | undefined;
  /** The site on the server; the project's only site is taken whatever it is called here. */
  site: string | undefined;
  /** `--content`: this folder in the place of the site's sources. */
  content: string | undefined;
}

/** One place of a page that names an item. */
export interface NamedPicture {
  /** The name as it is written after `asset:`: a path, a former path or `~<id>`. */
  name: string;
  /** From the folder the command runs in, `/`-separated. */
  file: string;
  line: number;
  page: { id: string | null; path: string | null };
}

export interface NamedPictures {
  /** How many pages were read. */
  pages: number;
  named: NamedPicture[];
  /** Pages, parts of them and folders that could not be read: they may name any item. `line` null: all of it. */
  unread: { file: string; line: number | null; why: string }[];
  /** Sources whose pages are not files on this computer. */
  elsewhere: { source: string; plugin: string }[];
}

/** A folder of pages. */
export interface PageFolder {
  root: string;
  mapper: PageMapper | null;
}

/** A file as answers name it: from the folder the command runs in, `/`-separated. */
export const fromHere = (file: string): string => path.relative(process.cwd(), file).split(path.sep).join('/') || '.';

function whyUnread(error: unknown): string {
  if (error instanceof SourceError) return error.message;
  const { code } = error as NodeJS.ErrnoException;
  if (code === undefined) throw error;
  return `It cannot be read (${code}).`;
}

async function folderOf(source: SourceConfig): Promise<PageFolder> {
  const root = await openWorkingFolder(source);
  return { root, mapper: pageMapperOf([{ prefix: '', source: source.id, rules: source.mappings ?? [] }]) };
}

function addPage(found: NamedPictures, file: string, { id, path: at, named, unread }: PageAssetNames): void {
  const page = { id, path: at };
  for (const { reference, line } of named) {
    found.named.push({ name: reference.slice(ASSET_SCHEME.length), file, line, page });
  }
  found.unread.push(...unread.map((part) => ({ file, ...part })));
}

/** Reads the pages of one folder, by their absolute file. */
export async function readPages({ root, mapper }: PageFolder): Promise<Map<string, SourceRead>> {
  const pages = new Map<string, SourceRead>();
  for (const document of await markdownFiles(root)) {
    if (mapper?.(document)?.kind === 'ignore') continue; // not a page
    const absolute = path.join(root, ...document.split('/'));
    pages.set(absolute, await readSource(absolute));
  }
  return pages;
}

/** One page that was read: its file below the root of its folder, as answers name it, and its names. */
export interface NamingPage {
  source: string;
  file: string;
  named: PageAssetNames['named'];
}

/** Adds the names of the pages of one folder, and gives them by page too. */
export function addNames(
  found: NamedPictures,
  { root, mapper }: PageFolder,
  pages: ReadonlyMap<string, SourceRead>,
  authoringDefault: string | null,
): NamingPage[] {
  const naming: NamingPage[] = [];
  for (const [absolute, read] of pages) {
    const file = fromHere(absolute);
    if (read.code) {
      found.unread.push({ file, line: null, why: read.message });
      continue;
    }
    const source = path.relative(root, absolute).split(path.sep).join('/');
    const names = pageAssetNames(read.text, { mapping: mapper?.(source) ?? null, authoringDefault });
    found.pages += 1;
    addPage(found, file, names);
    naming.push({ source, file, named: names.named });
  }
  return naming;
}

export const nothingFound = (): NamedPictures => ({ pages: 0, named: [], unread: [], elsewhere: [] });

/**
 * Reads the folders of a site's working files, in the order of its sources; `content`: this folder in their place. One
 * that cannot be read, and a source whose pages are not here, are told in `found`.
 */
export async function eachFolder(
  { sources }: Site,
  content: string | undefined,
  found: NamedPictures,
  read: (folder: PageFolder) => Promise<void>,
): Promise<void> {
  async function attempt(name: string, open: () => Promise<PageFolder>): Promise<void> {
    try {
      await read(await open());
    } catch (error) {
      found.unread.push({ file: name, line: null, why: whyUnread(error) });
    }
  }

  if (content !== undefined) {
    const root = path.resolve(content);
    return attempt(fromHere(root), async () => ({ root, mapper: null }));
  }
  for (const source of sources.filter(({ enabled }) => enabled)) {
    if (source.plugin !== LOCAL_MARKDOWN_ID) found.elsewhere.push({ source: source.id, plugin: source.plugin });
    else await attempt(fromHere(String(source.settings.root)), () => folderOf(source));
  }
}

/** Every `asset:` name in the working files of a site, in the order of its sources and their files. */
export async function namedPictures({ config, site: id, content }: NamedPicturesOptions): Promise<NamedPictures> {
  const site = siteOnServer(await loadProject(config), id);
  const { authoringDefault } = await readSiteCode(site.codeRoot);
  const found = nothingFound();
  await eachFolder(site, content, found, async (folder) => {
    addNames(found, folder, await readPages(folder), authoringDefault);
  });
  return found;
}
