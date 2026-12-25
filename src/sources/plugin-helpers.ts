// Pure helpers for content-source plugins (`foliwake/plugin-helpers`). No I/O.
//
// substituteFrontMatterId() is the one engine-provided normalization step a
// Markdown plugin may apply: when the engine assigned a page ID that differs
// from the file's front-matter `id`, only the value of that `id:` line is
// replaced; every other byte of the document stays as it was (the origin map
// stays `identity`). The other helpers let a Markdown plugin read its native
// identity and image references with exactly the engine's rules, without
// importing engine internals.
import path from 'node:path';

import * as sheets from '@foliwake/tabular-core';

import { isValidId } from '../content/paths.js';
import * as artKeys from '../content/art-keys.js';
import { imageReferencePath } from '../content/media.js';
import { documentImageReferences } from '../content/page.js';

import * as dataHelpers from './data-helpers.js';

// Data files (src/sources/data-helpers.ts), with their types spelled out here: the published declarations of this
// module import nothing from engine internals (test/sources/packaging.test.js).

/** What `dataReferences` is told: ReadPageRequest `dataExtensions` (absent or null: off) and the default dialect. */
export interface DataReferenceOptions {
  dataExtensions?: readonly string[] | null;
  authoringDefault?: string | null;
}

/**
 * The data links of a Foliwake Markdown document at `document` (a source-relative posix path), each once:
 * `reference` as written, `path` the source-relative path it names; empty when data files are off. Offer each as
 * media, then its record (`companionsRecordOf(path)`) when it has one, then the files it names (`companionReferences`).
 */
export const dataReferences: (
  markdown: Uint8Array,
  document: string,
  options?: DataReferenceOptions,
) => Array<{ reference: string; path: string }> = dataHelpers.dataReferences;
/** The source-relative paths of the companion files a record names; empty when the record is not valid. */
export const companionReferences: (record: Uint8Array, dataPath: string) => string[] = dataHelpers.companionReferences;
/** The companion record of a data file: `<data path>.companions.json`. */
export const companionsRecordOf: (dataPath: string) => string = dataHelpers.companionsRecordOf;
/** The largest size of a data file, companion record, companion file or narration sidecar; null otherwise. */
export const dataMaxBytesOf: (sourcePath: string) => number | null = dataHelpers.dataMaxBytesOf;
/** The media type of a data file, companion record, companion file or narration sidecar; null otherwise. */
export const dataMediaTypeOf: (sourcePath: string) => string | null = dataHelpers.dataMediaTypeOf;
/** The pointer file of a data file (file-layer §4): `<data path>.ptr`. */
export const pointerPathOf: (dataPath: string) => string = dataHelpers.pointerPathOf;
/** The narration sidecar of an MP3: `<mp3 path>.source.json`. */
export const narrationSidecarOf: (audio: string) => string = dataHelpers.narrationSidecarOf;
/** Whether a path names an MP3's narration sidecar (`<name>.mp3.source.json`). */
export const isNarrationSidecar: (file: string) => boolean = dataHelpers.isNarrationSidecar;

// Sheet tabs (ReadTableRequest, structured-content.md §5.6): the engine's own rules, so a plugin reads exactly
// the columns the engine then selects, and refuses exactly the grids the engine refuses.

/** The 0-based columns of a tab whose header text a request names (`<column>.<language>` when localized). */
export const sheetColumnIndexes: (
  headers: readonly string[],
  requests: readonly { column: string; localized: boolean }[],
) => number[] = sheets.sheetColumnIndexes;
/** Why a tab's grid is over the limits (rows, 256 columns, cells read), or null: checked before any data is read. */
export const sheetGridProblem: (
  grid: { rows: number; columns: number; read: number },
  limits: { maxRows: number; maxCells?: number },
) => string | null = sheets.sheetGridProblem;
/** The letters of a 0-based column (A, …, IV), as A1 notation names it. */
export const columnLetters: (index: number) => string = sheets.columnLetters;
/** At most 256 columns in a tab's grid. */
export const SHEET_COLUMNS: number = sheets.SHEET_COLUMNS;

/** How `dataMediaFiles` looks up a plugin's files (source-relative posix paths). */
export interface DataFileAccess {
  /**
   * Whether the source has this path (exact letter case) as something the page brings: a regular file, or an entry
   * the plugin then refuses in readMedia (e.g. a link it never follows). False offers nothing for it.
   */
  exists(sourcePath: string): Promise<boolean>;
  /** The bytes of a companion record, or null when it is not read (too large): readMedia then reports it. */
  readRecord(sourcePath: string): Promise<Uint8Array | null>;
}
/** One data file a page offers as media: `path` source-relative (the handle), `name` as the page names it. */
export interface DataMediaFile {
  path: string;
  name: string;
}
/**
 * The data files of a page in the order the engine accepts them: each data link, an MP3's narration sidecar and
 * the companion record when they exist, then the companion files the record names. Empty when data files are off.
 */
export const dataMediaFiles: (
  markdown: Uint8Array,
  document: string,
  options: DataReferenceOptions,
  access: DataFileAccess,
) => Promise<DataMediaFile[]> = dataHelpers.dataMediaFiles;
/**
 * The extensions a source downloads to offer the data files of a site with these data extensions (the extensions,
 * `.json` of records and sidecars, the last extension of each companion kind); empty when data files are off.
 */
export const dataDownloadExtensions: (dataExtensions: readonly string[] | null | undefined) => string[] =
  dataHelpers.dataDownloadExtensions;
/** A data path's size limit before it is read and the code of a refusal. */
export interface DataLimit {
  code: 'CONTENT_DATA_TOO_LARGE' | 'SOURCE_LIMIT_EXCEEDED';
  bytes: number;
}
/** Its class limit (CONTENT_DATA_TOO_LARGE) when below the job's media limit, else that (SOURCE_LIMIT_EXCEEDED). */
export const dataLimitOf: (sourcePath: string, maxMediaBytes: number) => DataLimit = dataHelpers.dataLimitOf;

/** True when `value` satisfies the content contract's page-ID grammar. */
export function isValidPageId(value: unknown): value is string {
  return typeof value === 'string' && isValidId(value);
}

// The front matter's `id` line: byte offsets of its value token (quotes
// excluded) in a latin1 view of the document, so offsets are byte offsets.
interface IdToken {
  start: number;
  end: number;
}

const FENCE = /^---[ \t]*$/;
// `id:` at column 1, then a plain or quoted single-line scalar and an optional comment.
const ID_KEY = /^id[ \t]*:(?=[ \t]|$)/;
const ID_LINE = /^id[ \t]*:[ \t]*(?:"([^"\\\r\n]*)"|'([^'\r\n]*)'|([^\s#'"\[\]{}|>&*!%@`,][^\r\n#]*?))?[ \t]*(?:#[^\r\n]*)?$/;

function findIdToken(view: string): { token: IdToken | null; reason: string | null } {
  // Lines with their start offsets; `\n` ends a line, a preceding `\r` is kept out of the content.
  const lines: Array<{ start: number; text: string }> = [];
  let offset = 0;
  while (offset <= view.length) {
    const newline = view.indexOf('\n', offset);
    const end = newline === -1 ? view.length : newline;
    const raw = view.slice(offset, end);
    lines.push({ start: offset, text: raw.endsWith('\r') ? raw.slice(0, -1) : raw });
    if (newline === -1) break;
    offset = newline + 1;
  }
  if (lines.length === 0 || !FENCE.test(lines[0].text)) return { token: null, reason: 'the document has no front matter (it must start with a `---` line)' };
  const close = lines.findIndex((line, i) => i > 0 && FENCE.test(line.text));
  if (close === -1) return { token: null, reason: 'the front matter has no closing `---` line' };
  let token: IdToken | null = null;
  for (const line of lines.slice(1, close)) {
    if (!ID_KEY.test(line.text)) continue;
    if (token) return { token: null, reason: 'the front matter has more than one `id:` line' };
    const match = ID_LINE.exec(line.text);
    const value = match ? (match[1] ?? match[2] ?? match[3]) : undefined;
    if (!match || value === undefined || value === '') return { token: null, reason: 'the front-matter `id:` value is not a single-line scalar' };
    // Index of the value inside the line: after the `:` and spaces, plus one for an opening quote.
    const colon = line.text.indexOf(':');
    let at = colon + 1;
    while (line.text[at] === ' ' || line.text[at] === '\t') at += 1;
    if (match[1] !== undefined || match[2] !== undefined) at += 1;
    token = { start: line.start + at, end: line.start + at + value.length };
  }
  if (!token) return { token: null, reason: 'the front matter has no `id:` line' };
  return { token, reason: null };
}

const latin1 = (bytes: Uint8Array): string => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');

/**
 * The front-matter `id` value as written (quotes removed), or null when the
 * document has no single, single-line `id:` value. The caller checks the
 * grammar (isValidPageId).
 */
export function frontMatterId(markdown: Uint8Array): string | null {
  const view = latin1(markdown);
  const { token } = findIdToken(view);
  if (!token) return null;
  return Buffer.from(markdown.subarray(token.start, token.end)).toString('utf8');
}

/**
 * `markdown` with the value of its front-matter `id:` line replaced by
 * `pageId`; every other byte unchanged (quotes, comment, line ending, body).
 * Returns a copy even when the value already equals `pageId`. Throws a
 * TypeError for an invalid page ID and an Error when the document has no
 * single substitutable `id:` line.
 */
export function substituteFrontMatterId(markdown: Uint8Array, pageId: string): Uint8Array {
  if (!isValidPageId(pageId)) throw new TypeError(`substituteFrontMatterId: ${JSON.stringify(pageId)} is not a valid page ID`);
  const view = latin1(markdown);
  const { token, reason } = findIdToken(view);
  if (!token) throw new Error(`substituteFrontMatterId: ${reason}`);
  const out = new Uint8Array(markdown.byteLength - (token.end - token.start) + pageId.length);
  out.set(markdown.subarray(0, token.start), 0);
  out.set(Buffer.from(pageId, 'latin1'), token.start); // ASCII: the page-ID grammar
  out.set(markdown.subarray(token.end), token.start + pageId.length);
  return out;
}

/**
 * The art key references (`art:<key>`, content contract §5.2 "Art keys") of a Foliwake Markdown document, each
 * once, in document order: `reference` as written, `key` without the scheme. An invalid key is left out (the
 * engine reports it when it validates the page). A plugin that serves art keys supplies, for each key, the
 * media files `_art/<variant>/<key>.<ext>` (ART_FOLDER) of the variants it knows; the engine picks the page's
 * country, else `default`. Lexical: nothing is read.
 */
export function artReferences(
  markdown: Uint8Array,
  { authoringDefault = null }: { authoringDefault?: string | null } = {},
): Array<{ reference: string; key: string }> {
  const text = new TextDecoder('utf-8').decode(markdown);
  const seen = new Set<string>();
  const out: Array<{ reference: string; key: string }> = [];
  for (const reference of documentImageReferences(text, authoringDefault)) {
    const key = artKeys.artKeyOf(reference);
    if (key === null || seen.has(key)) continue;
    seen.add(key);
    out.push({ reference, key });
  }
  return out;
}

/** The reserved folder of resolved art keys at the source root, and its shared variant. */
export const ART_FOLDER: string = artKeys.ART_FOLDER;
export const ART_DEFAULT_VARIANT: string = artKeys.ART_DEFAULT_VARIANT;
/** The form of an art key (without `art:`) and of a country variant. */
export const ART_KEY: RegExp = artKeys.ART_KEY;
export const ART_VARIANT: RegExp = artKeys.ART_VARIANT;
/** The source-relative file of a key in one variant: `_art/<variant>/<key><extension>`. */
export const artFileOf: (variant: string, key: string, extension: string) => string = artKeys.artFileOf;

// A virtual absolute root: references are resolved lexically against it.
const VIRTUAL_ROOT = path.resolve('/foliwake-source-root');

/**
 * Local image references of a Foliwake Markdown document at `document` (a
 * source-relative posix path), with the content contract's rules (§5.2):
 * `reference` as written, `path` the source-relative posix path it names.
 * References that are not local images inside the source root are left out
 * (the engine reports them when it validates the page). Lexical: nothing is read.
 * `authoringDefault`: the site's default dialect, as `readPage` receives it; a page may name its own.
 */
export function imageReferences(markdown: Uint8Array, document: string, { authoringDefault = null }: { authoringDefault?: string | null } = {}): Array<{ reference: string; path: string }> {
  const text = new TextDecoder('utf-8').decode(markdown);
  const sourceFile = path.join(VIRTUAL_ROOT, ...document.split('/'));
  const seen = new Set<string>();
  const out: Array<{ reference: string; path: string }> = [];
  for (const reference of documentImageReferences(text, authoringDefault)) {
    if (seen.has(reference)) continue;
    seen.add(reference);
    const resolved = imageReferencePath({ contentRoot: VIRTUAL_ROOT, sourceFile, reference });
    if (resolved) out.push({ reference, path: resolved });
  }
  return out;
}

/** A diagnostic of one generated page, as the engine reports it (lines/columns of the generated document). */
export interface GeneratedPageDiagnostic {
  code: string;
  severity: 'error' | 'warning';
  line: number;
  column: number;
  message: string;
  fix: string | null;
}

const SAFE_DOCUMENT_SEGMENT = (segment: string): boolean => segment !== '' && segment !== '.' && segment !== '..' && !segment.startsWith('.') && !/[\\\0]/.test(segment);

/**
 * Runs the engine's own page validator (the same `processPage` the sync
 * pipeline uses; no second rule set) over one generated document: front
 * matter, component fences and their schemas, headings, raw HTML, links and
 * image references. `document` is the source-relative posix path the page
 * will have (`*.md`). Images whose bytes are passed in `media` (keyed by the
 * source-relative path `imageReferences()` returns) are decoded and checked
 * like at sync; other image references are checked for their form only.
 * Site-level checks (duplicate IDs/paths across pages, links to other pages,
 * ownership) need the whole source and run at sync. Writes only to a private
 * temporary directory that is removed before it returns.
 */
export async function validateGeneratedPage(markdown: Uint8Array, document: string, options: { media?: Readonly<Record<string, Uint8Array>> } = {}): Promise<GeneratedPageDiagnostic[]> {
  if (!(markdown instanceof Uint8Array)) throw new TypeError('validateGeneratedPage: markdown must be bytes');
  if (typeof document !== 'string' || !document.endsWith('.md') || !document.split('/').every(SAFE_DOCUMENT_SEGMENT)) throw new TypeError('validateGeneratedPage: document must be a relative posix path ending in .md');
  const { mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises');
  const os = await import('node:os');
  const { processPage } = await import('../content/page.js');
  const { createPublishMediaProvider } = await import('../media/index.js');
  const root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-validate-page-'));
  try {
    const file = path.join(root, ...document.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, markdown);
    const supplied = new Set<string>();
    for (const [name, bytes] of Object.entries(options.media ?? {})) {
      if (!name.split('/').every(SAFE_DOCUMENT_SEGMENT) || !(bytes instanceof Uint8Array)) throw new TypeError('validateGeneratedPage: media keys must be relative posix paths with byte values');
      const target = path.join(root, ...name.split('/'));
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, bytes);
      supplied.add(name);
    }
    // Images that are not supplied exist as empty placeholders, so their references pass the existence check; only supplied bytes are decoded.
    for (const ref of imageReferences(markdown, document)) {
      if (supplied.has(ref.path)) continue;
      const target = path.join(root, ...ref.path.split('/'));
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, new Uint8Array(0), { flag: 'a' });
    }
    const real = createPublishMediaProvider({ contentRoot: root });
    const unchecked = { ok: true as const, width: 1, height: 1, src: '/media/unchecked', srcset: [{ width: 1, url: '/media/unchecked' }] };
    const media = { describe: async (relativePath: string) => (supplied.has(relativePath) ? real.describe(relativePath) : unchecked) };
    // Items of the media catalog are the site's: only the form of a reference to one is checked here.
    const { localAssets } = await import('../catalog/index.js');
    const unasked = { kind: 'unasked' as const, why: 'It is looked up at a sync.', fix: 'Sync the source.' };
    const assets = localAssets({ link: unasked, contentRoot: root });
    const processed = await processPage({ cwd: root, contentRoot: root, absoluteFile: file, media, assets });
    const told = processed.result.diagnostics.filter((d) => d.code !== 'CONTENT_ASSET_UNCHECKED');
    return told.map((d) => ({ code: d.code, severity: d.severity, line: d.line, column: d.column, message: d.message, fix: d.fix }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
