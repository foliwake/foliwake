// Table files of a Markdown folder (docs/contracts/structured-content.md §5.4): a file a collection names, read by
// the content contract's rule (exact letter case, real folders, no link followed, nothing hidden). The path must be
// one the engine named for this session; anything else, `..` included, is refused before the disk is touched.
import { lstat } from 'node:fs/promises';
import path from 'node:path';

import { FolderNames } from '../../shared/folder-names.js';
import type { ReadTableFileRequest, SourceDiagnostic, TableFileResult } from '../plugin-api.js';
import { readWithin } from './data-media.js';
import { exactEntry } from './entries.js';

/** A relative posix path of names: no empty, `.`, `..` or hidden segment, no backslash. */
function isPlainPath(relative: string): boolean {
  if (relative.includes('\\') || relative.startsWith('/')) return false;
  return relative.split('/').every((s) => s !== '' && s !== '.' && s !== '..' && !s.startsWith('.'));
}

type Fail = (code: string, message: string, kind?: 'missing' | 'error', retryable?: boolean) => TableFileResult;

function failureOf(sourceId: string, request: ReadTableFileRequest): Fail {
  return (code, message, kind = 'error', retryable = false) => {
    const diagnostic: SourceDiagnostic = {
      code,
      severity: 'error',
      operation: 'readTableFile',
      source: sourceId,
      nativeId: null,
      origin: { kind: 'file', file: request.path, line: 1, column: 1 },
      message,
      fix: null,
      retryable,
    };
    if (kind === 'missing') return { kind, path: request.path, diagnostic };
    return { kind, path: request.path, diagnostic, retryable, retryAfterMs: null };
  };
}

/**
 * The bytes of a table file under `root`. `named`: the table files the engine named for the session; a request for
 * any other path is refused (SOURCE_INVALID_OUTPUT). `names`: the folders the scan that asks has listed already.
 */
export async function readLocalTableFile(
  sourceId: string,
  root: string,
  request: ReadTableFileRequest,
  named: readonly string[],
  names: FolderNames = new FolderNames(),
): Promise<TableFileResult> {
  const fail = failureOf(sourceId, request);
  if (!named.includes(request.path) || !isPlainPath(request.path)) {
    return fail('SOURCE_INVALID_OUTPUT', `${request.path} is not a table file of this site's collections`);
  }
  const kind = await exactEntry({ root, names }, request.path);
  if (kind === 'link') return fail('SOURCE_UNSUPPORTED', `${request.path} is a symbolic link; links are not followed`);
  if (kind !== 'file') return fail('SOURCE_ITEM_MISSING', `${request.path} is not a file of the folder`, 'missing');
  const absolute = path.join(root, ...request.path.split('/'));
  try {
    const info = await lstat(absolute);
    const limit = () => ({ code: 'SOURCE_LIMIT_EXCEEDED', bytes: request.maxBytes });
    const read = await readWithin({ file: absolute, handle: request.path, size: info.size }, limit, {
      limits: { maxMediaBytes: request.maxBytes },
    });
    if ('message' in read) return fail(read.code, read.message);
    return { kind: 'ready', path: request.path, bytes: read.bytes, revision: null };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'error';
    if (code === 'ENOENT') return fail('SOURCE_ITEM_MISSING', `${request.path} was removed during the sync`, 'missing');
    return fail('SOURCE_UNAVAILABLE', `${request.path} cannot be read (${code})`, 'error', true);
  }
}
