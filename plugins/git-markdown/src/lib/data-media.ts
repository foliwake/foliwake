// Data files as media of a git-markdown page: readPage offers each data file, sidecar, companion record and
// companion file of the page (only when the request names the site's `dataExtensions`); readMedia reads one
// from the pinned commit with the data size limits. Data files are never read from the Drive art folder.
import type {
  MediaReference,
  MediaResult,
  OperationContext,
  ReadPageRequest,
  RepositoryAccess,
} from 'foliwake/plugin-api';
import type { DataMediaFile } from 'foliwake/plugin-helpers';
import { dataMediaTypeOf } from 'foliwake/plugin-helpers';

import { isArtFolderPath } from './art-keys.js';
import { dataFilesOf, dataSizeProblem, dataWords } from './data-files.js';
import { recordUse } from './drive-media.js';
import { isRepositoryFailure, retryAfterOf } from './failures.js';
import { fileProblem, lfsProblem } from './file-problem.js';
import { isLfsPointer, lineOf, MAX_PATH } from './paths.js';
import type { ItemProblem, PageItem, Scan } from './scan-types.js';
import { UNSUPPORTED_FIX, type SessionTools } from './session-tools.js';

/** Why readPage stops a page (its error result). */
export type PageProblem = ItemProblem & { retryable: boolean; retryAfterMs: number | null };

/** The error result of a readMedia, tied to the page's reference. */
export type MediaFailure = (
  code: string,
  message: string,
  fix?: string | null,
  retryable?: boolean,
  retryAfterMs?: number | null,
) => MediaResult;

type PageText = { bytes: Uint8Array; text: string };

const refusal = (message: string, fix: string): PageProblem => {
  return { code: 'SOURCE_UNSUPPORTED', message, fix, retryable: false, retryAfterMs: null };
};

/**
 * Why this source refuses a data path a page offers: too long, or in the Drive art folder (whose committed files
 * are ignored; data files are read from the commit only). Null when it is fine.
 */
function dataPathProblem(tools: SessionTools, scan: Scan, item: PageItem, file: DataMediaFile): PageProblem | null {
  if (file.name.length > MAX_PATH || tools.repoPath(file.path).length > MAX_PATH) {
    return refusal(`${item.file} links a data file path longer than ${MAX_PATH} characters`, 'Use a shorter path.');
  }
  const inArt = scan.art?.owns(file.path) || (scan.keys !== null && isArtFolderPath(file.path));
  if (!inArt) return null;
  const message = `${item.file}: ${file.name} is in the Drive art folder; data files are read from the commit only`;
  return refusal(message, 'Move the data file out of the art folder.');
}

/** Registers a data handle of this scan and returns its media reference (origin: where the page names it). */
function offerData(tools: SessionTools, scan: Scan, item: PageItem, text: string, file: DataMediaFile) {
  const origin = tools.fileOrigin(item.file, lineOf(text, file.name));
  recordUse(scan, file.path, item.nativeId, origin);
  scan.data.add(file.path);
  const reference: MediaReference = { name: file.name, handle: file.path, origin };
  return reference;
}

/** The page's data files from the commit, or the page problem of a retryable repository failure. */
async function listDataFiles(
  scan: Scan,
  item: PageItem,
  page: PageText,
  request: ReadPageRequest,
  repository: RepositoryAccess,
): Promise<DataMediaFile[] | PageProblem> {
  const options = {
    dataExtensions: request.dataExtensions ?? null,
    authoringDefault: request.authoringDefault ?? null,
    reserved: scan.tableFiles,
  };
  try {
    return await dataFilesOf({ bytes: page.bytes, path: item.path }, options, {
      repository,
      byPath: scan.index.byPath,
    });
  } catch (error) {
    if (!isRepositoryFailure(error)) throw error;
    const { code, retryable } = error;
    return { code, message: `${item.file}: ${error.message}`, fix: null, retryable, retryAfterMs: retryAfterOf(error) };
  }
}

/**
 * The media of the page's data files (none unless readPage is told `dataExtensions`), or the problem that stops
 * the page: a retryable repository failure while a companion record is read, or a data path this source refuses.
 */
export async function dataMediaOf(
  tools: SessionTools,
  scan: Scan,
  item: PageItem,
  page: PageText,
  request: ReadPageRequest,
  repository: RepositoryAccess,
): Promise<{ media: MediaReference[] } | { error: PageProblem }> {
  if (!request.dataExtensions) return { media: [] };
  const files = await listDataFiles(scan, item, page, request, repository);
  if (!Array.isArray(files)) return { error: files };
  const media: MediaReference[] = [];
  for (const file of files) {
    const refused = dataPathProblem(tools, scan, item, file);
    if (refused) return { error: refused };
    media.push(offerData(tools, scan, item, page.text, file));
  }
  return { media };
}

/** readMedia of a data file, record, sidecar or companion: from the pinned commit, with the data size limits. */
export async function readDataMedia(
  tools: SessionTools,
  scan: Scan,
  handle: string,
  op: OperationContext,
  fail: MediaFailure,
): Promise<MediaResult> {
  const pre = tools.precheck(op);
  if (pre) return fail(pre.code, pre.message, null, pre.retryable);
  const file = tools.repoPath(handle);
  const mediaType = dataMediaTypeOf(handle);
  if (!mediaType) return fail('CONTENT_IMAGE_TYPE', `${file} is not a supported data file type`);
  const problem = fileProblem(scan.index, handle, dataWords(op.limits.maxMediaBytes), tools.repoPath);
  if (problem) return fail(problem.code, problem.message, problem.fix);
  const repository = tools.accessOf(op);
  if (typeof repository === 'string') return fail('SOURCE_UNSUPPORTED', repository, UNSUPPORTED_FIX);
  let bytes: Uint8Array;
  try {
    bytes = await repository.read(handle, op.limits.maxMediaBytes);
  } catch (error) {
    if (!isRepositoryFailure(error)) throw error;
    return fail(error.code, `${file}: ${error.message}`, null, error.retryable, retryAfterOf(error));
  }
  const refused = isLfsPointer(bytes)
    ? lfsProblem(file, 'data file')
    : dataSizeProblem(file, handle, bytes.byteLength, op.limits.maxMediaBytes);
  if (refused) return fail(refused.code, refused.message, refused.fix);
  return { kind: 'ready', bytes, mediaType, revision: scan.index.pin.commit };
}
