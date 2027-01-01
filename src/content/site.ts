// Site scan and site-level checks (§2.1, §2.4, §5.1).

import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { RESERVED_PREFIXES } from '@foliwake/release-formats/constants';
import { compileGlob, globMatches } from '@foliwake/release-formats/query';
import { type Diagnostic, hasErrors, makeDiagnostic, sortDiagnostics } from './diagnostics.js';
import { createLocalMediaProvider, type MediaProvider } from '../media/index.js';
import { stateDir } from '@foliwake/release-formats/brand';
import type { PageAssets } from './page-assets.js';
import { type SourceRead, readSource } from './page-source.js';
import type { PageMapper } from './page-mapping.js';
import { type PageResult, type ProcessPageOptions, type ProcessedPage, processPage, type RenderPagesFilter, toPosix } from './page.js';
import { type PageCache, cachedPage } from './page-cache.js';
import type { Digest } from '../shared/canonical.js';
import { FolderNames } from '../shared/folder-names.js';
import { mountedAt } from '../shared/mounts.js';
import { artRootOf } from './art-keys.js';
import type { DataSettings } from '../files/kinds.js';
import { imageLimitsOf } from '../files/size-limits.js';
import { type DataProvider, createLocalDataProvider } from '../files/provider.js';

/** buildSite options. `cwd` is required (an absolute path, checked at run time). */
export interface BuildSiteOptions {
  cwd?: string;
  /** Absolute content root (default `<cwd>/content`). */
  contentRoot?: string | undefined;
  media?: MediaProvider | undefined;
  renderPages?: RenderPagesFilter | undefined;
  /** Site blocks for `blocks-v2` pages (page.ts `siteBlocks`); absent on publication paths. */
  siteBlocks?: ProcessPageOptions['siteBlocks'];
  /** The templates of the code pages are compiled against (page.ts `templates`); absent on source scans. */
  templates?: ProcessPageOptions['templates'];
  /** The default dialect of the code pages are compiled against (page.ts `authoringDefault`). */
  authoringDefault?: ProcessPageOptions['authoringDefault'];
  /**
   * The inline reference tables of that code and where their images are (page.ts `references`);
   * absent: not resolved.
   */
  references?: ProcessPageOptions['references'];
  /** Whether a page that names no image gets one of its body (page.ts `pageImage`). Absent: it gets none. */
  pageImage?: ProcessPageOptions['pageImage'];
  /** The right of closed blocks (page.ts `readers`); absent: a page with a mark is an error. */
  readers?: ProcessPageOptions['readers'];
  /** How browsers load content images (page.ts `imageLoading`, site setting `media.loading`). Absent: `lazy`. */
  imageLoading?: ProcessPageOptions['imageLoading'];
  /**
   * The source path mappings of the content root (page-mapping.ts): each file's mapping. A file an
   * `ignore` rule matches is not a page. Absent or null: no file has one (front matter only).
   */
  mapper?: PageMapper | null | undefined;
  /**
   * Path globs of pages another system serves on the same host (site.yaml `links.external`): links
   * to them are not reported as unknown. Absent: none.
   */
  externalLinks?: readonly string[] | undefined;
  /** Processed pages kept on disk (page-cache.ts): an unchanged page is not parsed again. Absent: none. */
  pageCache?: PageCache | null | undefined;
  /**
   * The source IDs of a combined multi-source root (each source in `<source-id>/`): a page's art keys resolve
   * in its own source's `_art/` (art-keys.ts artRootOf). Absent or null: one root, keys resolve in its `_art/`.
   */
  sourceRoots?: readonly string[] | null | undefined;
  /**
   * The site's data setting (src/sites/file-settings.ts): links to data files are checked (page-data.ts). Absent or
   * null: they are ordinary links, as on every site without the setting. A page cache given with it must have the
   * setting in its context (src/content/page-cache.ts): a page cached without data links has no data dependencies.
   */
  data?: DataSettings | null | undefined;
  /** Where data files are described (a publication's hashed addresses); absent: the content folder (dev links). */
  dataProvider?: DataProvider | undefined;
  /** How `asset:` references are resolved (page.ts `assets`); absent or null: a page that has one is an error. */
  assets?: PageAssets | null;
  /** Every Markdown file below the content root (absolute), when the caller has listed them: no folder is listed. */
  files?: readonly string[] | undefined;
  /** The pages by their absolute file, as they were read already: no folder is listed and no page is read again. */
  reading?: PagesRead | undefined;
  /**
   * The digest of a page file (absolute) whose bytes cannot change, when it is known: a file of a snapshot, by its
   * manifest. With a page cache, such a page is opened only when the cache does not have it. Absent: each is read.
   */
  digestOf?: ((absoluteFile: string) => Digest | undefined) | undefined;
}

export type PagesRead = ReadonlyMap<string, SourceRead>;

/** buildSite result: pages sorted by source, every diagnostic sorted. */
export interface SiteResult {
  pages: PageResult[];
  diagnostics: Diagnostic[];
}

// Node's `code` of a caught error (ENOENT, …), when it has one.
function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
}

/**
 * Every `*.md` file below `root`, skipping names that start with `.`. A folder that is a snapshot read where it is
 * (shared/mounts.ts) is listed as a folder; any other link is passed over.
 */
async function listMarkdownFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory() || mountedAt(absolute) !== undefined) await walk(absolute);
      else if (entry.isFile() && entry.name.endsWith('.md')) found.push(absolute);
    }
  };
  await walk(root);
  return found;
}

async function pageFiles(
  root: string,
  mapper: PageMapper | null,
  { reading, files: listed }: Pick<BuildSiteOptions, 'reading' | 'files'>,
): Promise<string[]> {
  if (reading !== undefined) return [...reading.keys()];
  const files = listed ?? (await listMarkdownFiles(root));
  return mapper ? files.filter((file) => mapper(toPosix(path.relative(root, file)))?.kind !== 'ignore') : [...files];
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function addDuplicates(
  entries: readonly ProcessedPage[],
  key: 'id' | 'path',
  positionKey: 'idPosition' | 'pathPosition',
  code: string,
  describe: (value: string, others: string[]) => { message: string; fix: string },
): void {
  const groups = new Map<string, ProcessedPage[]>();
  for (const entry of entries) {
    const value = entry.result[key];
    if (value === null || !entry.index[positionKey]) continue;
    let group = groups.get(value);
    if (!group) {
      group = [];
      groups.set(value, group);
    }
    group.push(entry);
  }
  for (const [value, group] of groups) {
    if (group.length < 2) continue;
    for (const entry of group) {
      const others = group
        .filter((other) => other !== entry)
        .map((other) => other.result.file)
        .sort(compareText);
      entry.result.diagnostics.push(
        makeDiagnostic({
          code,
          file: entry.result.file,
          ...entry.index[positionKey],
          ...describe(value, others),
        }),
      );
    }
  }
}

const PAGE_CONCURRENCY = 4;

function listPaths(paths: Iterable<string>): string {
  const sorted = [...paths].sort(compareText);
  if (sorted.length === 0) return '(none)';
  return sorted.length > 10 ? `${sorted.slice(0, 10).join(', ')}, …` : sorted.join(', ');
}

function isReservedLink(pathname: string): boolean {
  return RESERVED_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

const EXTERNAL_LINK_FIX = 'A page another system serves on this host goes in site.yaml `links.external`.';

/** Whether a link names a page another system serves (one of the external globs). */
function externalLinkFilter(globs: readonly string[] = []): (pathname: string) => boolean {
  const compiled = globs.map(compileGlob);
  return (pathname) => compiled.some((glob) => globMatches(glob, pathname));
}

// CONTENT_LINK_UNKNOWN_PATH on every path-absolute link that names no page, reserved path or external page.
function addUnknownLinks(entries: readonly ProcessedPage[], externalLinks: readonly string[] | undefined): void {
  const paths = entries.map((entry) => entry.result.path);
  const knownPaths = new Set(paths.filter((value): value is string => value !== null));
  const isExternalLink = externalLinkFilter(externalLinks);
  let told: string | null = null; // the known pages, sorted once for all unknown links
  for (const entry of entries) {
    for (const link of entry.index.links) {
      const isKnown = knownPaths.has(link.pathname) || isReservedLink(link.pathname) || isExternalLink(link.pathname);
      if (isKnown) continue;
      told ??= listPaths(knownPaths);
      entry.result.diagnostics.push(
        makeDiagnostic({
          code: 'CONTENT_LINK_UNKNOWN_PATH',
          file: entry.result.file,
          line: link.line,
          column: link.column,
          message: `Link target ${JSON.stringify(link.pathname)} matches no page.`,
          fix: `Check the path; known pages: ${told}. ${EXTERNAL_LINK_FIX}`,
        }),
      );
    }
  }
}

// What the files of the pages are checked with: one listing of each folder for this build, and on a site with the data
// setting its page option `data` (one provider for every page).
function fileChecks(
  contentRoot: string,
  settings: DataSettings | null,
  provider: DataProvider | undefined,
): Pick<ProcessPageOptions, 'names' | 'data'> {
  const names = new FolderNames();
  if (settings === null) return { names };
  return { names, data: { settings, provider: provider ?? createLocalDataProvider({ contentRoot, settings }), names } };
}

/**
 * Scans the content root, validates every page and the site index.
 * Never throws for content problems.
 */
// One page: from the page cache when its inputs are unchanged, else processed (and cached).
// The image provider of a build that brings none: local, cached in the state folder, held to the site's image limit.
function defaultMediaProvider(cwd: string, root: string, data: DataSettings | null | undefined) {
  const cacheDir = path.join(stateDir(cwd), 'cache', 'media');
  return createLocalMediaProvider({ contentRoot: root, cacheDir, limits: imageLimitsOf(data) });
}

type DigestOf = BuildSiteOptions['digestOf'];

function processFile(cache: PageCache | null, digestOf: DigestOf, options: ProcessPageOptions): Promise<ProcessedPage> {
  if (!cache) return processPage(options);
  const { cwd, contentRoot, absoluteFile, renderPages } = options;
  const file = toPosix(path.relative(cwd, absoluteFile));
  const source = toPosix(path.relative(contentRoot, absoluteFile));
  const artRoot = toPosix(path.relative(contentRoot, options.artRoot ?? contentRoot));
  const place = { absoluteFile, contentRoot, file, source, artRoot };
  // A page that was read already for this build is compiled from that reading: its digest is of those bytes.
  const digest = options.sourceRead === undefined ? digestOf?.(absoluteFile) : undefined;
  const input = { ...place, mapping: options.mapping ?? null, renderPages, digest };
  // The cache may have read the file to know its bytes: the page is then made from that reading.
  const compute = (read?: SourceRead) => processPage(read === undefined ? options : { ...options, sourceRead: read });
  return cachedPage(cache, input, compute);
}

/** The options of one file of buildSite: its mapping and where its art keys resolve (art-keys.ts artRootOf). */
function fileOptions(
  site: Pick<BuildSiteOptions, 'mapper' | 'sourceRoots'> & Omit<ProcessPageOptions, 'absoluteFile' | 'mapping'>,
  absoluteFile: string,
): ProcessPageOptions {
  const { mapper, sourceRoots, ...page } = site;
  const source = toPosix(path.relative(page.contentRoot, absoluteFile));
  const mapping = mapper ? mapper(source) : null;
  const artRoot = artRootOf(page.contentRoot, sourceRoots ?? null, source);
  return { ...page, absoluteFile, mapping, artRoot };
}

/**
 * Every file processed, a few at once, so images are prepared in parallel (src/media bounds the image work). After a
 * failure no other file is begun, and it is thrown once nothing runs any more: the caller may then remove the folder.
 */
async function eachFile(files: readonly string[], process: (file: string) => Promise<ProcessedPage>) {
  const entries: ProcessedPage[] = [];
  let next = 0;
  const lane = async (): Promise<void> => {
    try {
      for (let i = next++; i < files.length; i = next++) entries[i] = await process(files[i]);
    } catch (error) {
      next = files.length;
      throw error;
    }
  };
  const lanes = await Promise.allSettled(Array.from({ length: Math.min(PAGE_CONCURRENCY, files.length) }, lane));
  for (const ended of lanes) if (ended.status === 'rejected') throw ended.reason;
  return entries;
}

type CompileFile = (file: string, assets: PageAssets | null, sourceRead?: SourceRead) => Promise<ProcessedPage>;

/** What every file of a build is compiled with; `digestOf` is for the page cache alone. */
type CompiledSite = Omit<Parameters<typeof fileOptions>[0], 'assets'> & { digestOf: DigestOf };

const compilerOf =
  (cache: PageCache | null, { digestOf, ...site }: CompiledSite): CompileFile =>
  (file, assets, sourceRead) =>
    processFile(cache, digestOf, fileOptions({ ...site, assets, sourceRead }, file));

/**
 * The pages of a build. Who has to be told all item names at once (PageAssets.prepare) needs them before a page is laid
 * out: every page is then made without a catalog first, and the ones that name an item again with the answer, from the
 * same reading of their file.
 */
async function pagesOf(
  files: readonly string[],
  assets: PageAssets | null,
  compile: CompileFile,
  reading: PagesRead | undefined,
) {
  if (assets?.prepare === undefined) return eachFile(files, (file) => compile(file, assets, reading?.get(file)));
  const naming = new Map<string, SourceRead>();
  const entries = await eachFile(files, async (file) => {
    const read = reading?.get(file) ?? (await readSource(file));
    const page = await compile(file, null, read);
    if (page.result.assetNames !== undefined) naming.set(file, read);
    return page;
  });
  await assets.prepare(entries.flatMap(({ result }) => (result.assetNames ?? []).map(({ reference }) => reference)));
  const again = new Map<string, ProcessedPage>();
  await eachFile([...naming.keys()], async (file) => {
    const page = await compile(file, assets, naming.get(file));
    again.set(file, page);
    return page;
  });
  return entries.map((entry, at) => again.get(files[at]!) ?? entry);
}

/** A page after the checks of the whole site; one with errors has no body, in any version. */
function checkedPage(result: PageResult): PageResult {
  result.diagnostics = sortDiagnostics(result.diagnostics);
  if (!hasErrors(result.diagnostics)) return result;
  result.body = null;
  delete result.full;
  return result;
}

const bySource = (a: ProcessedPage, b: ProcessedPage) => compareText(a.result.source, b.result.source);

export async function buildSite({
  cwd, contentRoot, media, renderPages, siteBlocks, templates, authoringDefault, imageLoading, externalLinks,
  mapper = null, references, pageCache = null, sourceRoots = null, data = null, dataProvider,
  assets = null, reading, files: listed, pageImage, digestOf, readers,
}: BuildSiteOptions = {}): Promise<SiteResult> {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
    throw new TypeError('buildSite: `cwd` must be an absolute path');
  }
  const root = contentRoot ?? path.join(cwd, 'content');
  if (!path.isAbsolute(root)) throw new TypeError('buildSite: `contentRoot` must be an absolute path');
  const provider = media ?? defaultMediaProvider(cwd, root, data);
  if (!provider || typeof provider.describe !== 'function') {
    throw new TypeError('buildSite: `media` must be a media provider with describe()');
  }
  if (renderPages !== undefined && typeof renderPages !== 'function') {
    throw new TypeError('buildSite: `renderPages` must be a function');
  }

  let files: string[];
  try {
    files = await pageFiles(root, mapper, { reading, files: listed });
  } catch (error) {
    const diagnostic = makeDiagnostic({
      code: 'CONTENT_READ_FAILED',
      file: toPosix(path.relative(cwd, root)) || '.',
      message: `The content folder cannot be read (${errorCode(error) ?? 'error'}).`,
      fix: 'Create the content folder or pass the correct content root.',
    });
    return { pages: [], diagnostics: [diagnostic] };
  }

  const inputs = { cwd, contentRoot: root, media: provider, renderPages, mapper, sourceRoots, digestOf };
  const compile = { siteBlocks, templates, authoringDefault, imageLoading, pageImage, references, readers };
  const compileFile = compilerOf(pageCache, { ...inputs, ...compile, ...fileChecks(root, data, dataProvider) });
  const entries = (await pagesOf(files, assets, compileFile, reading)).sort(bySource);

  addDuplicates(entries, 'id', 'idPosition', 'CONTENT_ID_DUPLICATE', (value, others) => ({
    message: `Page ID ${JSON.stringify(value)} is also used by ${others.join(', ')}.`,
    fix: 'Give each page a unique `id`. Do not change the ID of an already published page.',
  }));
  addDuplicates(entries, 'path', 'pathPosition', 'CONTENT_PATH_DUPLICATE', (value, others) => ({
    message: `Page path ${JSON.stringify(value)} is also used by ${others.join(', ')}.`,
    fix: 'Give each page a unique `path`.',
  }));

  addUnknownLinks(entries, externalLinks);

  const pages = entries.map(({ result }) => checkedPage(result));
  const diagnostics = sortDiagnostics(pages.flatMap((page) => page.diagnostics));
  return { pages, diagnostics };
}
