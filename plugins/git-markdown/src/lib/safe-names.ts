// Branch and folder names a git-markdown source accepts: the subset of Git's ref rules the engine
// applies to a branch, and safe relative folders inside the repository. Pure.
import { CONTROL } from './repository-url.js';

/** A git branch name (the subset of git check-ref-format the engine applies). */
export function isSafeBranch(name: unknown): name is string {
  if (typeof name !== 'string' || name.length === 0 || Buffer.byteLength(name) > 255) return false;
  if (CONTROL.test(name) || /[ ~^:?*[\\]/.test(name)) return false;
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/')) return false;
  if (name.endsWith('.') || name.endsWith('.lock')) return false;
  if (name.includes('..') || name.includes('//') || name.includes('@{') || name === '@') return false;
  return name.split('/').every((segment) => segment !== '' && !segment.startsWith('.'));
}

export const normalizeSubfolder = (subfolder: string): string =>
  subfolder.endsWith('/') ? subfolder.slice(0, -1) : subfolder;

/**
 * '' (the repository root) or a relative posix folder without '.', '..' or
 * empty segments, backslashes or control characters (one trailing '/' is
 * accepted and removed). The configured folder itself may start with '.':
 * the hidden-path rule applies only below it (Git acquisition contract).
 */
export function isSafeSubfolder(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (value === '') return true;
  const s = normalizeSubfolder(value);
  if (s === '' || Buffer.byteLength(s) > 1000 || CONTROL.test(s)) return false;
  if (s.includes('\\') || s.startsWith('/')) return false;
  return s.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}
