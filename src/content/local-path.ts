// The path rules a page's local file references share (images, src/content/media.ts, and data files,
// src/content/data-reference.ts): a reference relative to the page becomes content-root-relative segments, and
// those segments must name a regular file inside the content folder, with the exact letter case of every segment.
// Each rule answers with a problem name; the callers keep their own words for it.
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import { FolderNames } from '../shared/folder-names.js';
import { realRootOf } from '../shared/mounts.js';

export const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
/** C0 and C1 control characters and DEL: never in a file path (HTML parsing turns a CR in a name into a LF). */
// eslint-disable-next-line no-control-regex
export const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** The fix for a path with one, written as it is or as a percent escape. */
export const CONTROL_FIX =
  'Remove tabs, line breaks and other control characters from the path, also escaped ones such as `%0D`; ' +
  'rename the file if its name has one.';
/** The fix for a path whose percent escapes cannot be decoded: usually a `%` that belongs to the file name. */
export const ENCODING_FIX =
  'Write a literal percent sign as `%25`, e.g. `100%25.png` for the file `100%.png`; ' +
  'any other escape must be valid, e.g. `%20` for a space.';

/** Why a reference is not a usable relative path; `suggestion` is set for a root path. */
export type LexicalProblem =
  | { problem: 'empty' | 'control' | 'url' | 'query' | 'backslash' | 'encoding' | 'forbidden' | 'outside' | 'folder' }
  | { problem: 'absolute'; suggestion: string };

export type LexicalPath = { ok: true; segments: string[] } | ({ ok: false } & LexicalProblem);

export function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

/** The content-root-relative segments of a reference written relative to `sourceFile` (nothing is read). */
export function relativeSegments(contentRoot: string, sourceFile: string, reference: string): LexicalPath {
  if (reference.trim() === '') return { ok: false, problem: 'empty' };
  if (CONTROL.test(reference)) return { ok: false, problem: 'control' };
  if (SCHEME.test(reference.trim()) || reference.startsWith('//')) return { ok: false, problem: 'url' };
  if (reference.startsWith('/') || reference.startsWith('\\')) {
    return { ok: false, problem: 'absolute', suggestion: rootPathSuggestion(contentRoot, sourceFile, reference) };
  }
  if (/[?#]/.test(reference)) return { ok: false, problem: 'query' };
  if (reference.includes('\\')) return { ok: false, problem: 'backslash' };
  const decoded = decodePath(reference);
  if (decoded === null) return { ok: false, problem: 'encoding' };
  if (CONTROL.test(decoded)) return { ok: false, problem: 'control' };
  if (decoded.includes('\\')) return { ok: false, problem: 'forbidden' };
  const lexical = path.resolve(path.dirname(sourceFile), decoded);
  if (!isInside(contentRoot, lexical)) return { ok: false, problem: 'outside' };
  const relative = path.relative(contentRoot, lexical);
  if (relative === '' || decoded.endsWith('/')) return { ok: false, problem: 'folder' };
  return { ok: true, segments: relative.split(path.sep) };
}

function decodePath(reference: string): string | null {
  try {
    return decodeURIComponent(reference);
  } catch {
    return null;
  }
}

// The same file written relative to the page, for the fix of a root path.
function rootPathSuggestion(contentRoot: string, sourceFile: string, reference: string): string {
  const contentRelativeDir = path.relative(contentRoot, path.dirname(sourceFile)).split(path.sep).join('/');
  const suggestion = path.posix.relative(contentRelativeDir || '.', reference.replace(/^[/\\]+/, ''));
  return suggestion.startsWith('.') ? suggestion : `./${suggestion}`;
}

/** Why segments name no usable file: `near` is the name on disk that differs only in letter case. */
export type FileProblem =
  { problem: 'root' | 'outside' | 'gone' | 'not-file' } | { problem: 'missing'; near?: string | undefined };

export type ExactFile = { ok: true; realPath: string; size: number } | ({ ok: false } & FileProblem);

/**
 * The real path of the regular file the segments name, inside the content folder, with the exact case. `names`: the
 * folders this reading has listed already (one build of the pages); absent: they are listed for this file.
 */
export async function findExactFile(
  contentRoot: string,
  segments: readonly string[],
  names: FolderNames = new FolderNames(),
): Promise<ExactFile> {
  // A folder of the content that is a snapshot read where it is (shared/mounts.ts) is the root of its own files.
  const realRoot = await realRootOf(contentRoot, segments);
  if (realRoot === null) return { ok: false, problem: 'root' };
  const realTarget = await realpath(path.join(contentRoot, ...segments)).catch(() => null);
  if (realTarget === null) return await missingTarget(contentRoot, segments, names);
  if (!isInside(realRoot, realTarget)) return { ok: false, problem: 'outside' };
  const caseProblem = await exactCaseProblem(contentRoot, segments, { names, isThere: true });
  if (caseProblem !== null) return caseProblem;
  const info = await stat(realTarget).catch(() => null);
  if (info === null) return { ok: false, problem: 'gone' };
  if (!info.isFile()) return { ok: false, problem: 'not-file' };
  return { ok: true, realPath: realTarget, size: info.size };
}

// On a case-sensitive filesystem a wrong letter case makes `realpath` fail; still name the file on disk.
async function missingTarget(contentRoot: string, segments: readonly string[], names: FolderNames): Promise<ExactFile> {
  const caseProblem = await exactCaseProblem(contentRoot, segments, { names, isThere: false });
  return caseProblem ?? { ok: false, problem: 'missing' };
}

// Exact on-disk case for every segment, even on case-insensitive filesystems. `isThere`: the disk has the file.
async function exactCaseProblem(
  contentRoot: string,
  segments: readonly string[],
  { names, isThere }: { names: FolderNames; isThere: boolean },
): Promise<ExactFile | null> {
  let directory = contentRoot;
  for (const segment of segments) {
    const isExact = await (isThere ? names.isExact(directory, segment) : names.has(directory, segment));
    if (!isExact) {
      return { ok: false, problem: 'missing', near: await names.near(directory, segment) };
    }
    directory = path.join(directory, segment);
  }
  return null;
}
