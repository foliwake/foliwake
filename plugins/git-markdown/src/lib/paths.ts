// Path rules of git-markdown: which folder-relative paths are hidden or unsafe, the stand-in native ID of a
// file that can only be reported, the line of a reference in a page, and Git LFS pointers. Pure.

/** Validator bound of document and origin paths. */
export const MAX_PATH = 1000;
/** The Git mode of a symbolic link. */
export const MODE_LINK = '120000';
const LFS_POINTER = Buffer.from('version https://git-lfs.github.com/spec/');

/** Whether bytes are a Git LFS pointer file rather than content. */
export function isLfsPointer(bytes: Uint8Array): boolean {
  if (bytes.byteLength >= 1024) return false;
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, LFS_POINTER.length));
  return head.equals(LFS_POINTER);
}

/** Hidden (connector policy, GAQ-8): ANY segment of the folder-relative path starts with '.'. */
export const isHidden = (relative: string): boolean => relative.split('/').some((segment) => segment.startsWith('.'));

/** A path the engine can materialize: non-empty posix segments, no '.'/'..', no backslash or control characters. */
export function safeRelativePath(relative: string): boolean {
  if (relative === '' || relative.startsWith('/') || /[\\\u0000-\u001f\u007f]/.test(relative)) return false;
  return relative.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/**
 * Native ID of an item that can only be reported (no usable front-matter id):
 * `<kind>:<path>`, or a digest-free shortened form when the path is too long.
 * @param index position in the tree (keeps long-path ids unique)
 */
export const pseudoId = (kind: string, relative: string, index: number): string =>
  relative.length <= MAX_PATH ? `${kind}:${relative}` : `${kind}:long-path-${index}`;

/** Line (1-based) of the first occurrence of `needle` in `text`, or 1. */
export function lineOf(text: string, needle: string): number {
  const at = text.indexOf(needle);
  if (at <= 0) return 1;
  let line = 1;
  for (let i = 0; i < at; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}
