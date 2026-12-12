// `foliwake drive check`: would ONE Google Docs lesson break a sync? The document (read now, or from a file) is
// checked as the google-drive-markdown reader's readPage checks it (the plugin's own code:
// @foliwake/google-drive-markdown/doc-check), with the site's blocks from --code, then its Markdown is compiled by
// the page pipeline as a sync compiles it (check-page.ts). Every diagnostic is shown as a sync's rejection names
// it (job-errors.ts rejectionOf): an error anywhere rejects the whole sync. With a «before»
// (--diff-against), that document is checked too and the two are compared (check-diff.ts).
// A document a sync's listing skips (a hidden name on its path) or an ignore rule matches is reported as skipped,
// before any image is downloaded; so is a path too long for the listing, as its error.
// What a local check cannot know is listed with each result (`unchecked`): the source's credentials (a sync
// refuses a page whose text holds one), and, unless --images, the images' bytes (stand-ins are used instead).
// Read-only: nothing is written to Drive, the store, snapshots or the state.
import { MAX_FILE_BYTES } from '@foliwake/release-formats/constants';

import { readSiteCode } from '../../content/site-code.js';
import { rejectionOf } from '../job-errors.js';
import { checkDocumentPath } from '../materialized.js';
import type { SourceBlock, SourceDiagnostic } from '../plugin-api.js';
import { sourceBlocksOf } from '../source-blocks.js';
import { rulesOf } from './bulk-select.js';
import { type CheckDiff, diffOf } from './check-diff.js';
import {
  type DocCheckModule,
  type Pictures,
  compileSynced,
  downloadedPictures,
  mappingFor,
  standInPictures,
} from './check-page.js';
import type { CompiledPage, Compilation } from './compare.js';
import { type PageRun, compilationOf } from './stamp-ids.js';

type Json = Record<string, any>;

export interface CheckOptions {
  /** the site's code folder (components/, site.yaml) */
  codeRoot: string;
  /** the document now (documents.get JSON) */
  now: Json;
  /** the document before (--diff-against), or null */
  before: Json | null;
  /** the document's path in the source, as the rules see it (`<folders>/<name>`); null: its Docs title */
  sourcePath: string | null;
  /** the source's mappings (a list of rules, or a source object with them); null: a stand-in path */
  rules: unknown;
  /** the source's ID (rule labels in messages); null: the source object's `id`, else "source" */
  sourceId: string | null;
  /** the source's `subfolder` setting (the prefix of Drive paths in messages and length checks); null: the
   * source object's `settings.subfolder`, else none */
  subfolder: string | null;
  /** the site's address (a link to it is kept as a root path, as a sync does) */
  siteUrl: string | null;
  /** download the images of the document now, as a sync does (else stand-in bytes) */
  images: boolean;
}

export interface ShownDiagnostic {
  code: string;
  severity: 'error' | 'warning';
  /** where it comes from: the reader (readPage) or the page pipeline (sync) */
  operation: string;
  /** the diagnostic as a sync's rejection names it: `<place>: <message>` */
  text: string;
  fix: string | null;
}

export interface DocCheck {
  documentId: string;
  revisionId: string | null;
  /** the page file the source's rules see (`<folders>/<name>.md`) */
  page: string;
  /** an ignore rule matches the page file: a sync does not read the document */
  ignored: boolean;
  /** a folder or file name on its path starts with '.': a sync's listing skips the document */
  hidden: boolean;
  /** the page's Markdown as a sync would store it; null: the reader refuses the document (or it is ignored) */
  markdown: string | null;
  /** the converter's Markdown, also when it has errors (what a diff compares) */
  draft: string;
  /** the converter's Markdown with each image named by its Docs object ID (what a diff compares) */
  comparable: string;
  /** inline object ID → the media name the Markdown gives its image */
  images: Record<string, string>;
  /** the images were downloaded (--images), not stand-ins */
  imagesDownloaded: boolean;
  diagnostics: ShownDiagnostic[];
  /** every error of the converter, with its element (a sync names the first one and counts the others) */
  problems: string[];
  /** the compiled page (null: not compiled) */
  compiled: CompiledPage | null;
  /** what this check could not check, so a sync may still refuse what it found no error in */
  unchecked: string[];
}

export interface CheckReport {
  now: DocCheck;
  before: DocCheck | null;
  diff: CheckDiff | null;
  /** how a sync would reject this document (null: no error found) */
  rejection: { code: string; message: string } | null;
}

interface Setup {
  run: PageRun;
  blocks: SourceBlock[] | null;
  rules: ReturnType<typeof rulesOf> | null;
  /** the source's ID, as rule labels and mapping messages name it */
  sourceId: string;
  /** the source's subfolder, normalized ('' for none) */
  subfolder: string;
  plugin: DocCheckModule;
  options: CheckOptions;
}

const UNCHECKED = {
  credentials: "credentials: the source's credentials are not known here (a sync refuses a page that holds one)",
  site: 'the site: the page is compiled alone (links to other pages unresolved; no path conflicts, no ownership)',
  images: 'images: not downloaded (stand-in bytes); --images downloads and checks them as a sync does',
  rules: "rules: without --mappings the page has a stand-in path and none of the rules' values (fields, path)",
};

/** What a check of this kind cannot know, in the order it is printed. */
function uncheckedOf(download: boolean, rules: boolean): string[] {
  return [
    UNCHECKED.credentials,
    UNCHECKED.site,
    ...(download ? [] : [UNCHECKED.images]),
    ...(rules ? [] : [UNCHECKED.rules]),
  ];
}

/** A wrong input of the check (a page path that cannot be one): the command line's fault, exit status 2. */
export class CheckInputError extends Error {}

/** The check of the document now, and of the one before with the differences when there is one. */
export async function checkDoc(options: CheckOptions): Promise<CheckReport> {
  const setup = await setupOf(options);
  const now = await checkOne(setup, options.now, options.images);
  const before = options.before === null ? null : (await checkOne(setup, options.before, false)).check;
  const diff = before === null ? null : await diffOf(before, now.check);
  const failure = rejectionOf(now.diagnostics);
  const rejection = failure === null ? null : { code: failure.code, message: failure.message };
  return { now: now.check, before, diff, rejection };
}

async function setupOf(options: CheckOptions): Promise<Setup> {
  const site = await readSiteCode(options.codeRoot);
  const compilation: Compilation = { ...(await compilationOf(options.codeRoot)), externalLinks: site.externalLinks };
  const run: PageRun = { compilation, pictures: new Map() };
  const rules = options.rules === null || options.rules === undefined ? null : rulesOf(options.rules);
  const specifier: string = '@foliwake/google-drive-markdown/doc-check';
  const plugin = (await import(specifier)) as DocCheckModule;
  const sourceId = sourceIdOf(options);
  const subfolder = subfolderOf(plugin, options);
  return { run, blocks: sourceBlocksOf(compilation.pack), rules, sourceId, subfolder, plugin, options };
}

/** One document: read as readPage reads it, then compiled when the reader accepts it; its raw diagnostics too. */
async function checkOne(
  setup: Setup,
  document: Json,
  download: boolean,
): Promise<{ check: DocCheck; diagnostics: SourceDiagnostic[] }> {
  const { options, plugin } = setup;
  const shown = shownOf(options.sourcePath, document);
  const page = shown.endsWith('.md') ? shown : `${shown}.md`;
  const { subfolder } = setup;
  const base = baseOf(document, page, download, setup.rules !== null);
  // As a sync's listing: a hidden name is skipped, then a path too long is an error; no image is downloaded.
  if (plugin.isHiddenPath(shown)) return { check: { ...base, hidden: true }, diagnostics: [] };
  const listed = plugin.listedProblem({ document, shown, path: page, subfolder });
  if (listed !== null) return finished(base, [listed]);
  const mapping = mappingFor(setup.rules, page, setup.sourceId);
  if (mapping.kind === 'ignore') return { check: { ...base, ignored: true }, diagnostics: [] };
  const pictures = download
    ? await downloadedPictures(plugin, { document, path: page, subfolder })
    : await standInPictures(setup.run, plugin.usableImages(document), page);
  const read = plugin.checkDocument({
    document,
    shown,
    path: page,
    subfolder,
    images: pictures.names,
    blocks: setup.blocks,
    authoringDefault: setup.run.compilation.authoringDefault,
    siteHosts: options.siteUrl ? [new URL(options.siteUrl).hostname.toLowerCase()] : [],
    maxPageBytes: MAX_FILE_BYTES,
  });
  const problems = read.problems.map((p) => (p.origin?.element ? `${p.origin.element}: ${p.message}` : p.message));
  const { draft, comparable } = read;
  const check: DocCheck = { ...base, draft, comparable, images: namesOf(pictures), problems };
  // A failed download stops readPage before the conversion, as in a sync.
  if (pictures.problem !== null) return finished(check, [pictures.problem]);
  if (read.markdown === null) return finished(check, read.diagnostics);
  const documentId = String(document.documentId ?? '');
  // The engine's check of the page a plugin returns (acquire-page.ts pageAcceptable): its document path.
  const badPath = checkDocumentPath(page);
  if (badPath !== null) return finished(check, [...read.diagnostics, pathDiagnostic(badPath, documentId)]);
  const compilation: Compilation = { ...setup.run.compilation, mapping };
  const synced = await compileSynced(
    { markdown: read.markdown, ranges: read.ranges, documentId },
    pictures,
    compilation,
    page,
  );
  const diagnostics = [...read.diagnostics, ...synced.diagnostics];
  return finished({ ...check, markdown: read.markdown, compiled: synced.page }, diagnostics);
}

function baseOf(document: Json, page: string, download: boolean, rules: boolean): DocCheck {
  return {
    documentId: String(document.documentId ?? ''),
    revisionId: typeof document.revisionId === 'string' ? document.revisionId : null,
    page,
    ignored: false,
    hidden: false,
    markdown: null,
    draft: '',
    comparable: '',
    images: {},
    imagesDownloaded: download,
    diagnostics: [],
    problems: [],
    compiled: null,
    unchecked: uncheckedOf(download, rules),
  };
}

function finished(check: DocCheck, diagnostics: SourceDiagnostic[]) {
  return { check: { ...check, diagnostics: diagnostics.map(shownOfDiagnostic) }, diagnostics };
}

const namesOf = (pictures: Pictures): Record<string, string> =>
  Object.fromEntries([...pictures.names].map(([objectId, { name }]) => [objectId, name]));

/** How a sync shows the document: its path in the source, else its Docs title (the Drive file's name). */
function shownOf(sourcePath: string | null, document: Json): string {
  if (sourcePath !== null) return checkedPath(sourcePath.replace(/^\/+|\/+$/g, ''), '--source-path');
  const title = typeof document.title === 'string' && document.title !== '' ? document.title : 'document';
  return checkedPath(title, 'the document title (give --source-path)');
}

// A path segment as a Drive listing accepts one (google-drive-markdown src/lib/tree-entry.ts safeName): no '/',
// backslash or control character, not '.' or '..'.
const BAD_SEGMENT = /[\\\u0000-\u001f\u007f]/;

/** The path, when each of its segments can be one; else a CheckInputError naming `what`. */
function checkedPath(value: string, what: string): string {
  const segments = value.split('/');
  const bad = segments.some((s) => s === '' || s === '.' || s === '..' || BAD_SEGMENT.test(s));
  if (bad) throw new CheckInputError(`${what} ${JSON.stringify(value)} is not a path of folder and file names`);
  return value;
}

/** A document path the engine refuses, as acquire-page.ts reports it. */
function pathDiagnostic(message: string, documentId: string): SourceDiagnostic {
  return {
    code: 'SOURCE_INVALID_OUTPUT',
    severity: 'error',
    operation: 'readPage',
    source: 'drive-check',
    nativeId: documentId,
    origin: null,
    message,
    fix: null,
    retryable: false,
  };
}

/** The source ID: given, else the `id` of a source object in the mappings file, else "source". */
function sourceIdOf(options: CheckOptions): string {
  if (options.sourceId !== null) return options.sourceId;
  const id = (options.rules as { id?: unknown } | null)?.id;
  return typeof id === 'string' && id !== '' ? id : 'source';
}

/** The subfolder: given, else the `settings.subfolder` of a source object in the mappings file, else none. */
function subfolderOf(plugin: DocCheckModule, options: CheckOptions): string {
  const given = options.subfolder;
  const configured = (options.rules as { settings?: { subfolder?: unknown } } | null)?.settings?.subfolder;
  const value = given ?? configured ?? '';
  const subfolder = plugin.subfolderOf(value);
  if (subfolder !== null) return subfolder;
  const what = given === null ? 'the "subfolder" setting in --mappings' : '--subfolder';
  throw new CheckInputError(`${what} ${JSON.stringify(value)} is not a folder path inside the Drive folder`);
}

function shownOfDiagnostic(d: SourceDiagnostic): ShownDiagnostic {
  const text = rejectionOf([{ ...d, severity: 'error' }])?.message ?? d.message;
  return { code: d.code, severity: d.severity, operation: d.operation, text, fix: d.fix };
}
