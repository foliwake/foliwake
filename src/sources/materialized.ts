// The materialized source of a sync (a snapshot's files directory): which document paths a plugin
// may name, and the files written there, listed for the manifest. Moved out of coordinator.ts.
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';

import { JobFailure } from './job-errors.js';

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A segment of a materialized path: not empty, not `.`/`..`, not hidden, no backslash or NUL. */
const SAFE_SEGMENT = (segment: string): boolean => segment !== '' && segment !== '.' && segment !== '..' && !segment.startsWith('.') && !/[\\\0]/.test(segment);

/** Why a plugin's document path cannot be materialized, or null when it can. */
export function checkDocumentPath(document: string): string | null {
  if (document.startsWith('/') || /^[A-Za-z]:/.test(document) || !document.split('/').every(SAFE_SEGMENT)) {
    return `document path ${JSON.stringify(document)} is absolute, escapes the source or names a hidden file`;
  }
  if (!document.endsWith('.md')) return `document path ${JSON.stringify(document)} must end in .md`;
  return null;
}

/** Every regular file under `root` (relative, `/`-separated, sorted); a link or other special file is refused. */
export async function listFiles(root: string, relative: string[] = []): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(path.join(root, ...relative), { withFileTypes: true })) {
    const name = [...relative, entry.name];
    const info = await lstat(path.join(root, ...name));
    if (info.isSymbolicLink()) throw new JobFailure('SOURCE_INVALID_OUTPUT', `materialized path ${name.join('/')} is a link`, 'rejected');
    if (info.isDirectory()) out.push(...(await listFiles(root, name)));
    else if (info.isFile()) out.push(name.join('/'));
    else throw new JobFailure('SOURCE_INVALID_OUTPUT', `materialized path ${name.join('/')} is not a regular file`, 'rejected');
  }
  return out.sort(compare);
}
