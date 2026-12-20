// Plugin helpers for data files (re-exported by plugin-helpers.ts): which data files a page links, and which
// companion files a companion record names, and in which order a plugin offers them. Lexical or pure: nothing is
// read from disk (dataMediaFiles reads only through the plugin's own DataFileAccess).
import path from 'node:path';

import { dataReferencePath } from '../content/data-reference.js';
import {
  NARRATION_SOURCE_SUFFIX,
  SIDECAR_MAX_BYTES,
  isNarrationSidecar,
  narrationSidecarOf,
} from '../content/narration.js';
import { documentLinkUrls } from '../content/page.js';
import { COMPANIONS_SUFFIX, companionsRecordOf, parseCompanions } from '../files/companions.js';
import { type FileKind, dataSettingsOfExtensions, fileContentType, kindForAny } from '../files/kinds.js';
import { COMPANION_MAX_BYTES, COMPANIONS_RECORD_MAX_BYTES } from '../files/limits.js';
import { POINTER_MAX_BYTES, POINTER_MEDIA_TYPE, POINTER_SUFFIX, pointerPathOf } from '../files/pointer.js';
import { preparedKind, preparedKindNames, preparedKindOfFile } from '../files/prepared.js';

// A virtual absolute root: references are resolved lexically against it.
const VIRTUAL_ROOT = path.resolve('/foliwake-source-root');

export interface DataReferenceOptions {
  /** ReadPageRequest `dataExtensions`; absent or null: data files are off and nothing is listed. */
  dataExtensions?: readonly string[] | null;
  /** The site's default dialect, as `readPage` receives it. */
  authoringDefault?: string | null;
  /**
   * Source-relative paths of collection inputs (SessionContext `tableFiles`): never offered as a page's data file;
   * the engine refuses such a link (CONTENT_DATA_IS_COLLECTION_INPUT).
   */
  reserved?: readonly string[] | null;
}

/**
 * The data links of a Foliwake Markdown document at `document` (a source-relative posix path), each once:
 * `reference` as written, `path` the source-relative path it names. Links that are not data links inside the
 * source are left out (the engine reports them). A plugin offers each as media, then its record
 * (`companionsRecordOf(path)`) when it has one, then the files the record names (`companionReferences`).
 */
export function dataReferences(markdown: Uint8Array, document: string, options: DataReferenceOptions = {}) {
  const { dataExtensions, authoringDefault = null, reserved = null } = options;
  if (!dataExtensions) return [];
  const settings = dataSettingsOfExtensions(dataExtensions);
  const text = new TextDecoder('utf-8').decode(markdown);
  const sourceFile = path.join(VIRTUAL_ROOT, ...document.split('/'));
  const out = new Map<string, { reference: string; path: string }>();
  for (const reference of documentLinkUrls(text, authoringDefault)) {
    const resolved = dataReferencePath({ contentRoot: VIRTUAL_ROOT, sourceFile, reference }, settings);
    const offered = resolved && !reserved?.includes(resolved);
    if (offered && !out.has(reference)) out.set(reference, { reference, path: resolved });
  }
  return [...out.values()];
}

/** The source-relative paths of the companion files a record names; empty when the record is not valid. */
export function companionReferences(record: Uint8Array, dataPath: string): string[] {
  const parsed = parseCompanions(record, dataPath);
  return parsed.ok ? parsed.companions.map((companion) => companion.name) : [];
}

export { companionsRecordOf, pointerPathOf };
export { isNarrationSidecar, narrationSidecarOf };

/** How a plugin's data files are looked up while `dataMediaFiles` lists them (source-relative posix paths). */
export interface DataFileAccess {
  /**
   * Whether the source has this path (exact letter case) as something the page brings: a regular file, or an entry
   * the plugin then refuses in readMedia (e.g. a link it never follows). False offers nothing for it.
   */
  exists(sourcePath: string): Promise<boolean>;
  /** The bytes of a companion record, or null when it is not read (too large): readMedia then reports it. */
  readRecord(sourcePath: string): Promise<Uint8Array | null>;
}

/** One file a page offers as media: `path` source-relative (the handle), `name` as the page names it. */
export interface DataMediaFile {
  path: string;
  name: string;
}

/**
 * The data files of a page, in the order the engine accepts them: each data link (its pointer `<path>.ptr` in its
 * place when the source has one: file-layer §4, the real file beside a pointer is never offered), then an MP3's
 * narration sidecar and the companion record when the source has them, then the companion files the record names. A
 * data link is listed even when its file is missing (readMedia reports it). Empty when data files are off.
 */
export async function dataMediaFiles(
  markdown: Uint8Array,
  document: string,
  options: DataReferenceOptions,
  access: DataFileAccess,
): Promise<DataMediaFile[]> {
  const files: DataMediaFile[] = [];
  const offer = (sourcePath: string, name = relativeTo(document, sourcePath)): void => {
    files.push({ path: sourcePath, name });
  };
  for (const ref of dataReferences(markdown, document, options)) {
    const pointer = pointerPathOf(ref.path);
    if (await access.exists(pointer)) offer(pointer);
    else offer(ref.path, ref.reference);
    const sidecar = narrationSidecarOf(ref.path);
    if (isNarrationSidecar(sidecar) && (await access.exists(sidecar))) offer(sidecar);
    const record = companionsRecordOf(ref.path);
    if (!(await access.exists(record))) continue;
    offer(record);
    const bytes = await access.readRecord(record);
    if (bytes !== null) for (const companion of companionReferences(bytes, ref.path)) offer(companion);
  }
  return files;
}

// A source-relative path written relative to the page's folder, each name percent-encoded: the engine resolves media
// names like links (a `#` or `%` in a file name must not become a fragment or an escape).
function relativeTo(document: string, sourcePath: string): string {
  const relative = path.posix.relative(path.posix.dirname(document), sourcePath);
  return relative
    .split('/')
    .map((segment) => (segment === '..' ? segment : encodeURIComponent(segment)))
    .join('/');
}

/**
 * The file extensions (lowercase, with the dot) a source downloads so that it can offer the data files of a site
 * with these data extensions: the extensions themselves, the last extension of companion records and narration
 * sidecars (`.json`), pointer files (`.ptr`) and every companion kind (`.zip`). Empty when data files are off.
 */
export function dataDownloadExtensions(dataExtensions: readonly string[] | null | undefined): string[] {
  if (!dataExtensions) return [];
  const companions = preparedKindNames().map((name) => preparedKind(name)?.suffix ?? '');
  const suffixes = [COMPANIONS_SUFFIX, NARRATION_SOURCE_SUFFIX, ...companions];
  const extensions = suffixes.map((suffix) => path.posix.extname(suffix)).filter((extension) => extension !== '');
  return [...new Set([...dataExtensions, ...extensions, POINTER_SUFFIX])].sort();
}

/** The limit a data file, record, companion or sidecar is checked against before it is read, and its code. */
export interface DataLimit {
  code: 'CONTENT_DATA_TOO_LARGE' | 'SOURCE_LIMIT_EXCEEDED';
  bytes: number;
}

/**
 * The size limit of a data path: its class limit (`dataMaxBytesOf`, code CONTENT_DATA_TOO_LARGE) when it is below
 * the job's media limit, else the job's media limit (code SOURCE_LIMIT_EXCEEDED).
 */
export function dataLimitOf(sourcePath: string, maxMediaBytes: number): DataLimit {
  const dataLimit = dataMaxBytesOf(sourcePath);
  if (dataLimit === null || dataLimit >= maxMediaBytes) return { code: 'SOURCE_LIMIT_EXCEEDED', bytes: maxMediaBytes };
  return { code: 'CONTENT_DATA_TOO_LARGE', bytes: dataLimit };
}

/**
 * The media type a plugin gives a data file, a companion record, a companion file, a narration sidecar or a pointer
 * file; null for anything else.
 */
export function dataMediaTypeOf(sourcePath: string): string | null {
  if (sourcePath.endsWith(COMPANIONS_SUFFIX) || isNarrationSidecar(sourcePath)) return 'application/json';
  if (sourcePath.endsWith(POINTER_SUFFIX)) return POINTER_MEDIA_TYPE;
  const prepared = preparedKindOfFile(path.posix.basename(sourcePath));
  if (prepared) return prepared.contentType;
  const extension = path.posix.extname(sourcePath).toLowerCase();
  return kindForAny(extension) ? (fileContentType(extension).split(';')[0] ?? null) : null;
}

/**
 * The largest size a data file, a companion record, a companion file or a narration sidecar may have (its class
 * decided by its path, a record first); null for anything else (an image keeps the job's media limit). A plugin
 * checks it before it reads. A data file's is its kind's default ceiling: a plugin is not told the site's limit,
 * which the engine applies to what was acquired (src/sources/acquire-data.ts).
 */
export function dataMaxBytesOf(sourcePath: string): number | null {
  if (sourcePath.endsWith(COMPANIONS_SUFFIX)) return COMPANIONS_RECORD_MAX_BYTES;
  if (sourcePath.endsWith(POINTER_SUFFIX)) return POINTER_MAX_BYTES;
  if (isNarrationSidecar(sourcePath)) return SIDECAR_MAX_BYTES;
  if (preparedKindOfFile(path.posix.basename(sourcePath))) return COMPANION_MAX_BYTES;
  return dataFileKindOf(sourcePath)?.ceilingBytes ?? null;
}

/** The kind of a data file path (not a record, sidecar or companion, classified as dataMaxBytesOf does); or null. */
export function dataFileKindOf(sourcePath: string): FileKind | null {
  if (sourcePath.endsWith(COMPANIONS_SUFFIX) || isNarrationSidecar(sourcePath)) return null;
  if (sourcePath.endsWith(POINTER_SUFFIX)) return null;
  if (preparedKindOfFile(path.posix.basename(sourcePath))) return null;
  return kindForAny(path.posix.extname(sourcePath).toLowerCase());
}
