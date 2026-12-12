// readPage of a git-markdown session: one Markdown file of the pinned commit as a ready page (its front-matter
// id mapped to the engine's page ID, identity locations, every local image, art key variant and data file it
// references as media, the recorded Drive image versions), or the error that ties the problem to the file.
import type {
  MediaReference,
  OperationContext,
  PageResult,
  ReadPageRequest,
  RepositoryAccess,
} from 'foliwake/plugin-api';
import { frontMatterId, imageReferences, substituteFrontMatterId } from 'foliwake/plugin-helpers';

import { isArtFolderPath } from './art-keys.js';
import { dataMediaOf } from './data-media.js';
import { observedOf } from './drive-art.js';
import { artMediaOf, recordUse } from './drive-media.js';
import { driveFingerprint, shadowedWarnings } from './drive-scan.js';
import { GIT_MARKDOWN_NORMALIZATION } from './descriptor.js';
import { isRepositoryFailure, retryAfterOf } from './failures.js';
import { lineOf, MAX_PATH } from './paths.js';
import type { PageItem, Scan } from './scan-types.js';
import { UNSUPPORTED_FIX, type SessionTools } from './session-tools.js';

const ART_FOLDER_SHOWN = '_art/, the folder of art keys';
const ART_FOLDER_FIX = 'Reference the picture by its art key, `art:<key>`.';

type Fail = (
  code: string,
  message: string,
  file: string | null,
  fix?: string | null,
  retryable?: boolean,
  retryAfterMs?: number | null,
) => PageResult;

/** The error result of this request, tied to `file` when known. */
function failFor(tools: SessionTools, request: ReadPageRequest): Fail {
  const { nativeId } = request;
  return (code, message, file, fix = null, retryable = false, retryAfterMs = null) => {
    const origin = file === null ? null : tools.fileOrigin(file);
    const diagnostic = tools.diagnostic({ code, operation: 'readPage', nativeId, message, fix, retryable, origin });
    return { kind: 'error', nativeId, diagnostic, retryable, retryAfterMs };
  };
}

/** The missing result: no Markdown file with this id at the pinned commit. */
function missing(tools: SessionTools, nativeId: string, revision: string): PageResult {
  const message = `no Markdown file with that id exists at commit ${revision}`;
  const code = 'SOURCE_ITEM_MISSING';
  const diagnostic = tools.diagnostic({ code, severity: 'warning', operation: 'readPage', nativeId, message });
  return { kind: 'missing', nativeId, diagnostic };
}

/** The item's Markdown with its front-matter id replaced by the page ID, or the error result. */
function pageMarkdown(
  bytes: Uint8Array,
  item: PageItem,
  request: ReadPageRequest,
  fail: Fail,
): Uint8Array | PageResult {
  try {
    return request.pageId === request.nativeId ? bytes : substituteFrontMatterId(bytes, request.pageId);
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'error';
    const message = `${item.file}: the front-matter id cannot be mapped to page id ${request.pageId} (${reason})`;
    return fail('CONTENT_ID_INVALID', message, item.file);
  }
}

/** The local image references of the page as media, or the error of the first that cannot be offered. */
async function imageMedia(
  tools: SessionTools,
  scan: Scan,
  item: PageItem,
  page: { bytes: Uint8Array; text: string; request: ReadPageRequest },
  op: OperationContext,
  fail: Fail,
): Promise<MediaReference[] | PageResult> {
  const { bytes, text, request } = page;
  const media: MediaReference[] = [];
  for (const ref of imageReferences(bytes, item.path, { authoringDefault: request.authoringDefault ?? null })) {
    if (ref.reference.length > MAX_PATH || tools.repoPath(ref.path).length > MAX_PATH) {
      const message = `${item.file} references an image path longer than ${MAX_PATH} characters`;
      return fail('SOURCE_UNSUPPORTED', message, item.file, 'Use a shorter image path.');
    }
    const origin = tools.fileOrigin(item.file, lineOf(text, ref.reference));
    // Every local image reference is offered; readMedia reports one that cannot be read, tied to this page and line.
    if (scan.keys && isArtFolderPath(ref.path)) {
      const message = `${item.file}: ${ref.reference} is in ${ART_FOLDER_SHOWN}`;
      return fail('SOURCE_UNSUPPORTED', message, item.file, ART_FOLDER_FIX);
    }
    recordUse(scan, ref.path, request.nativeId, origin);
    media.push({ name: ref.reference, handle: ref.path, origin, ...(await driveFingerprint(scan, ref.path, op)) });
  }
  return media;
}

/** The listed item of the request, or the result that answers it (missing, duplicate or a listed problem). */
function itemOf(tools: SessionTools, scan: Scan, request: ReadPageRequest, fail: Fail): PageItem | PageResult {
  const list = scan.byNativeId.get(request.nativeId) ?? [];
  const [item] = list;
  if (!item) return missing(tools, request.nativeId, scan.index.pin.commit);
  if (list.length > 1) {
    const message = `page id ${JSON.stringify(request.nativeId)} is used by ${list.map((e) => e.file).join(', ')}`;
    return fail('CONTENT_ID_DUPLICATE', message, item.file, 'Give each page a unique `id`.');
  }
  if (item.problem) return fail(item.problem.code, item.problem.message, item.file, item.problem.fix);
  return item;
}

const isResult = (value: object): value is PageResult => 'kind' in value;

/** The Markdown bytes of the item from the engine's copy of the pinned commit, or the error result. */
async function itemBytes(repository: RepositoryAccess, item: PageItem, op: OperationContext, fail: Fail) {
  try {
    return await repository.read(item.path, op.limits.maxPageBytes);
  } catch (error) {
    if (!isRepositoryFailure(error)) throw error;
    const message = `${item.file}: ${error.message}`;
    return fail(error.code, message, item.file, null, error.retryable, retryAfterOf(error));
  }
}

/** readPage of a session. */
export async function readPage(
  tools: SessionTools,
  request: ReadPageRequest,
  op: OperationContext,
): Promise<PageResult> {
  const scan = tools.scanOf(request.scanId);
  const revision = scan.index.pin.commit;
  const fail = failFor(tools, request);
  const pre = tools.precheck(op);
  if (pre) return fail(pre.code, pre.message, null, null, pre.retryable);
  // No silent fallback: this session can only answer for its pinned commit.
  if (request.expectedRevision !== null && request.expectedRevision !== revision) {
    const requested = `the requested revision ${request.expectedRevision}`;
    const message = `${requested} is not the commit this sync is pinned to (${revision})`;
    return fail('SOURCE_CHANGED', message, null, 'Sync again.');
  }
  const item = itemOf(tools, scan, request, fail);
  if (isResult(item)) return item;
  const repository = tools.accessOf(op);
  if (typeof repository === 'string') return fail('SOURCE_UNSUPPORTED', repository, item.file, UNSUPPORTED_FIX);
  const bytes = await itemBytes(repository, item, op, fail);
  if (isResult(bytes)) return bytes;
  // The blob is content-addressed and pinned; its identity cannot have changed.
  if (frontMatterId(bytes) !== request.nativeId) {
    return fail('SOURCE_INVALID_OUTPUT', `${item.file} does not carry the id it was listed with`, item.file);
  }
  const markdown = pageMarkdown(bytes, item, request, fail);
  if (isResult(markdown)) return markdown;
  return readyPage(tools, scan, item, { bytes, markdown, request, repository }, op, fail);
}

/** The ready page of an item whose bytes and Markdown are read: media, observed versions and warnings. */
async function readyPage(
  tools: SessionTools,
  scan: Scan,
  item: PageItem,
  page: { bytes: Uint8Array; markdown: Uint8Array; request: ReadPageRequest; repository: RepositoryAccess },
  op: OperationContext,
  fail: Fail,
): Promise<PageResult> {
  const { bytes, markdown, request } = page;
  const text = new TextDecoder('utf-8').decode(bytes);
  const media = await imageMedia(tools, scan, item, { bytes, text, request }, op, fail);
  if (!Array.isArray(media)) return media;
  const authoringDefault = request.authoringDefault ?? null;
  const keyed = await artMediaOf(tools, scan, item, { bytes, text, authoringDefault }, op);
  if ('error' in keyed) return keyed.error;
  media.push(...keyed.media);
  const data = await dataMediaOf(tools, scan, item, { bytes, text }, request, page.repository);
  if ('error' in data) {
    const { code, message, fix, retryable, retryAfterMs } = data.error;
    return fail(code, message, item.file, fix, retryable, retryAfterMs);
  }
  media.push(...data.media);
  const handles = media.map((m) => m.handle);
  const observed = scan.art ? await observedOf(scan.art, op, handles, scan.keys) : undefined;
  return {
    kind: 'ready',
    nativeId: request.nativeId,
    pageId: request.pageId,
    revision: scan.index.pin.commit,
    normalizationVersion: GIT_MARKDOWN_NORMALIZATION,
    fetchedAt: new Date().toISOString(),
    document: item.path,
    markdown,
    locations: { kind: 'identity', file: item.file },
    media,
    diagnostics: scan.art ? shadowedWarnings(tools, scan, item, handles) : [],
    ...(observed === undefined ? {} : { observed }),
  };
}
