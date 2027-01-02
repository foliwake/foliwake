// Table files of a git-markdown source (docs/contracts/structured-content.md §5.4): a file a collection names, read
// from the engine's copy of the pinned commit. Only paths the engine named for the session are read, and only when
// the pinned folder lists them as regular files: a link, a submodule, a folder or a path outside it is refused.
import type { OperationContext, ReadTableFileRequest, TableFileResult } from 'foliwake/plugin-api';

import { isRepositoryFailure, retryAfterOf } from './failures.js';
import { isHidden, isLfsPointer, MODE_LINK, safeRelativePath } from './paths.js';
import type { SessionTools } from './session-tools.js';

/**
 * The table files the engine downloads with the pinned folder: exactly those the live code names. A file only the
 * waiting code names is read apart with readOutside, so it can neither fail nor exhaust the live acquisition.
 */
export function tableIncludePaths(tableFiles: readonly string[] | undefined, waiting: readonly string[] | undefined) {
  return (tableFiles ?? []).filter((file) => !(waiting ?? []).includes(file));
}

type Fail = (
  code: string,
  message: string,
  kind?: 'missing' | 'error',
  retryable?: boolean,
  retryAfterMs?: number | null,
) => TableFileResult;

function failureOf(tools: SessionTools, request: ReadTableFileRequest): Fail {
  return (code, message, kind = 'error', retryable = false, retryAfterMs: number | null = null) => {
    const origin = tools.fileOrigin(tools.repoPath(request.path));
    const diagnostic = tools.diagnostic({ code, operation: 'readTableFile', message, retryable, origin });
    if (kind === 'missing') return { kind, path: request.path, diagnostic };
    return { kind, path: request.path, diagnostic, retryable, retryAfterMs };
  };
}

/** The table files the engine named in create(): all of them, and those only the waiting code names. */
export interface NamedTables {
  all: readonly string[];
  waiting: readonly string[];
}

/** readTableFile of a session; `named`: the table files the engine named in create(). */
export async function readTableFile(
  tools: SessionTools,
  request: ReadTableFileRequest,
  op: OperationContext,
  named: NamedTables,
  collection = false,
): Promise<TableFileResult> {
  const fail = failureOf(tools, request);
  const file = tools.repoPath(request.path);
  if (!named.all.includes(request.path) || !safeRelativePath(request.path) || isHidden(request.path)) {
    return fail('SOURCE_INVALID_OUTPUT', `${file} is not a file of this site's collections`);
  }
  const scan = tools.scanOf(request.scanId);
  const files = collection ? scan.index.collectionDocuments : scan.index.byPath;
  const entry = files.get(request.path);
  if (!entry || entry.type === 'tree')
    return fail('SOURCE_ITEM_MISSING', `${file} is not in the repository`, 'missing');
  if (entry.type !== 'blob' || entry.mode === MODE_LINK) {
    return fail('SOURCE_UNSUPPORTED', `${file} is a link or a submodule; only regular files are read`);
  }
  const repository = tools.accessOf(op);
  if (typeof repository === 'string') return fail('SOURCE_UNSUPPORTED', repository);
  try {
    const bytes = named.waiting.includes(request.path)
      ? await repository.readOutside(request.path, request.maxBytes)
      : await repository.read(request.path, request.maxBytes);
    if (isLfsPointer(bytes))
      return fail('SOURCE_UNSUPPORTED', `${file} is a Git LFS pointer; LFS content is not supported`);
    return { kind: 'ready', path: request.path, bytes, revision: scan.index.pin.commit };
  } catch (error) {
    if (!isRepositoryFailure(error)) throw error;
    return fail(error.code, `${file}: ${error.message}`, 'error', error.retryable, retryAfterOf(error));
  }
}
