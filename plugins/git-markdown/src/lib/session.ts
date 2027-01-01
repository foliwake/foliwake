// A git-markdown session: one configured source, read through the engine's Git acquisition. It pins one
// commit (indexed once, folder-index.ts) and serves every scan, page and image of the session from it;
// checkConnection only resolves the branch. Without the engine's repository access every operation fails
// closed with SOURCE_UNSUPPORTED; a RepositoryFailure's code, retryability and wait are passed on unchanged.
import { randomBytes } from 'node:crypto';

import type {
  ConnectionResult,
  ItemBatch,
  ItemDescriptor,
  OperationContext,
  RepositoryAccess,
  ScanHandle,
  ScanScope,
  SessionContext,
  SourceDiagnostic,
  SourceSession,
} from 'foliwake/plugin-api';

import type { DriveArt } from './drive-art.js';
import { driveConnectionProblem, driveImagesOf, listedFingerprint, ownManifest } from './drive-scan.js';
import { codedError, isRepositoryFailure } from './failures.js';
import { indexFolder } from './folder-index.js';
import { MAX_PATH } from './paths.js';
import { readMedia } from './read-media.js';
import { readTableFile } from './table-files.js';
import { readPage } from './read-page.js';
import type { Index, PageItem, Scan } from './scan-types.js';
import { createSessionTools, UNSUPPORTED_FIX, type SessionTools } from './session-tools.js';
import type { GitSettings } from './settings.js';

const BATCH = 200;

/** checkConnection: the branch resolves (and the Drive art folder can be used), or why not. */
async function checkConnection(
  tools: SessionTools,
  driveArt: DriveArt | null,
  op: OperationContext,
): Promise<ConnectionResult> {
  const { target, binding, sourceId, redact } = tools;
  const fail = (d: SourceDiagnostic): ConnectionResult => ({
    ok: false,
    target,
    revision: null,
    binding,
    diagnostics: [d],
  });
  const pre = tools.precheck(op);
  if (pre) return fail(tools.diagnostic({ ...pre, operation: 'checkConnection' }));
  const repository = tools.accessOf(op);
  if (typeof repository === 'string') {
    const code = 'SOURCE_UNSUPPORTED';
    return fail(tools.diagnostic({ code, operation: 'checkConnection', message: repository, fix: UNSUPPORTED_FIX }));
  }
  try {
    const { commit } = await repository.resolve();
    op.logger.info(redact(`git-markdown ${sourceId}: ${target} is readable at ${commit}`));
    const drive = await driveConnectionProblem(tools, driveArt, op);
    if (drive) return { ok: false, target, revision: commit, binding, diagnostics: [drive] };
    return { ok: true, target, revision: commit, binding, diagnostics: [] };
  } catch (error) {
    if (!isRepositoryFailure(error)) throw error;
    op.logger.warn(redact(`git-markdown ${sourceId}: connection check failed (${error.code})`));
    const { code, message, retryable } = error;
    return fail(tools.diagnostic({ code, operation: 'checkConnection', message, retryable }));
  }
}

/** The index's pages by native ID, only the wanted ones for a scoped scan. */
function pagesByNativeId(index: Index, wanted: Set<string> | null): Map<string, PageItem[]> {
  const byNativeId = new Map<string, PageItem[]>();
  for (const page of index.pages) {
    if (!wanted || wanted.has(page.nativeId)) {
      byNativeId.set(page.nativeId, [...(byNativeId.get(page.nativeId) ?? []), page]);
    }
  }
  return byNativeId;
}

/**
 * The items a scan lists: each native ID once (two files with one id are a readPage error, CONTENT_ID_DUPLICATE).
 * The index is complete, so a scoped scan answers every requested id (never a false "missing"). An unscoped
 * listing stops at one more than the item budget: enough for the engine to see it exceeded
 * (SOURCE_LIMIT_EXCEEDED), never a silently truncated "complete" discovery.
 */
function listedItems(byNativeId: Map<string, PageItem[]>, scoped: boolean, maxItems: number): PageItem[] {
  const all = [...byNativeId.values()].map((list) => list[0]).filter((item) => item !== undefined);
  return !scoped && all.length > maxItems ? all.slice(0, maxItems + 1) : all;
}

/** The descriptor of a listed item; its path only when the native ID names one file. */
function listedItem(scan: Scan, item: PageItem): ItemDescriptor {
  // Two files with one native ID stay CONTENT_ID_DUPLICATE: no document path for them.
  const one = scan.byNativeId.get(item.nativeId)?.length === 1 && item.path.length <= MAX_PATH;
  return {
    nativeId: item.nativeId,
    revision: scan.index.pin.commit,
    title: item.path.slice(0, 500),
    ...(one ? { path: item.path } : {}),
  };
}

/** Lets timers and cancellation run between the pages of a batch: a fingerprint parses the page. */
async function breathe(op: OperationContext): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  if (op.signal.aborted) throw codedError('SOURCE_CANCELLED', 'the operation was cancelled', { retryable: false });
}

/**
 * The fingerprint of an item: with a Drive art folder a sync keeps pages by it; without one it is for the check of
 * waiting edits only, because the commit is cheap to read again.
 */
async function fingerprintOf(scan: Scan, item: PageItem, op: OperationContext): Promise<Partial<ItemDescriptor>> {
  const value = scan.ignoresPath(item.path) ? null : await listedFingerprint(scan, item, op);
  return scan.art ? { fingerprint: value } : { editFingerprint: value };
}

/** listItems: one batch of the scan's items from `cursor`, each with its fingerprint or null. */
async function listItems(tools: SessionTools, scanId: string, cursor: string | null, op: OperationContext) {
  const scan = tools.scanOf(scanId);
  if (op.signal.aborted) throw codedError('SOURCE_CANCELLED', 'the operation was cancelled', { retryable: false });
  const start = cursor === null ? 0 : /^\d{1,9}$/.test(cursor) ? Number(cursor) : -1;
  if (start < 0 || start > scan.items.length) throw codedError('SOURCE_INVALID_OUTPUT', 'invalid listItems cursor');
  const slice = scan.items.slice(start, start + BATCH);
  const end = start + slice.length;
  const complete = end >= scan.items.length;
  const items: ItemDescriptor[] = [];
  for (const item of slice) {
    await breathe(op);
    items.push({ ...listedItem(scan, item), ...(await fingerprintOf(scan, item, op)) });
  }
  const batch: ItemBatch = { items, next: complete ? null : String(end), complete };
  return batch;
}

/**
 * A session over one source.
 * @param requested requestRepository was available and accepted the request in create()
 * @param driveArt the Drive art folder of `driveImages`, or null
 */
export function createSession(
  settings: GitSettings,
  ctx: SessionContext,
  requested: boolean,
  driveArt: DriveArt | null = null,
): SourceSession {
  const tools = createSessionTools(settings, ctx, requested);
  let indexing: Promise<Index> | null = null;
  let closed = false;

  const assertOpen = () => {
    if (closed) throw new Error('git-markdown: the session is closed');
  };

  /** The session's pinned folder, indexed once; a failed pin may be retried by a later scan. */
  function indexOf(repository: RepositoryAccess, op: OperationContext): Promise<Index> {
    if (!indexing) {
      indexing = indexFolder(repository, op, tools, driveArt);
      // A failed pin may be retried by a later scan of the session (the engine allows it).
      indexing.catch(() => {
        indexing = null;
      });
    }
    return indexing;
  }

  async function beginScan(scope: ScanScope, op: OperationContext): Promise<ScanHandle> {
    const pre = tools.precheck(op);
    if (pre) throw codedError(pre.code, pre.message, { retryable: pre.retryable });
    const repository = tools.accessOf(op);
    if (typeof repository === 'string') throw codedError('SOURCE_UNSUPPORTED', repository);
    // RepositoryFailures (code, retryable, retryAfterMs) propagate unchanged.
    const index = await indexOf(repository, op);
    const wanted = scope.kind === 'items' ? new Set(scope.nativeIds) : null;
    const byNativeId = pagesByNativeId(index, wanted);
    const items = listedItems(byNativeId, wanted !== null, op.limits.maxItems);
    const scanId = `gm_${randomBytes(8).toString('hex')}`;
    const art = await driveImagesOf(tools, driveArt, op);
    const keys = art && driveArt ? driveArt.keysOf(art, (o) => ownManifest(tools, driveArt, index, o)) : null;
    const dataExtensions = ctx.dataExtensions ?? null;
    tools.scans.set(scanId, {
      index,
      items,
      byNativeId,
      handles: new Map(),
      data: new Set(),
      dataExtensions,
      ignoresPath: ctx.ignoresPath ?? (() => false),
      tableFiles: ctx.tableFiles ?? [],
      art,
      keys,
    });
    return { scanId, consistency: 'immutable-revision', revision: index.pin.commit, binding: tools.binding };
  }

  return {
    async checkConnection(op) {
      assertOpen();
      return checkConnection(tools, driveArt, op);
    },
    async beginScan(scope, op) {
      assertOpen();
      return beginScan(scope, op);
    },
    async listItems(scanId, cursor, op) {
      assertOpen();
      return listItems(tools, scanId, cursor, op);
    },
    async readPage(request, op) {
      assertOpen();
      return readPage(tools, request, op);
    },
    async readMedia(request, op) {
      assertOpen();
      return readMedia(tools, request, op);
    },
    async listCollectionDocuments(scanId, root, op) {
      assertOpen();
      const pre = tools.precheck(op);
      if (pre) throw codedError(pre.code, pre.message, { retryable: pre.retryable });
      if (tools.collectionDocumentRoot(root) !== root)
        throw codedError('SOURCE_INVALID_OUTPUT', 'unknown collection root');
      const entries = tools.scanOf(scanId).index.collectionDocuments;
      const rootEntry = entries.get(root);
      const paths = [...entries].filter(([name]) => tools.collectionDocumentRoot(name) === root);
      if (rootEntry?.type !== 'tree' || paths.some(([name]) => name !== root && !name.startsWith(`${root}/`))) {
        throw codedError(
          'SOURCE_UNSUPPORTED',
          'a collection root must be a folder and its spelling must match exactly',
        );
      }
      return paths.filter(([, entry]) => entry.type !== 'tree').map(([name]) => name);
    },
    async readCollectionDocument(request, op) {
      assertOpen();
      const all = tools.collectionDocumentRoot(request.path) ? [request.path] : [];
      return readTableFile(tools, request, op, { all, waiting: [] }, true);
    },
    async readTableFile(request, op) {
      assertOpen();
      return readTableFile(tools, request, op, { all: ctx.tableFiles ?? [], waiting: ctx.waitingTableFiles ?? [] });
    },
    async close() {
      closed = true;
      tools.scans.clear();
      indexing = null;
    },
  };
}
