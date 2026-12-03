// Reading the content tree, moved from index.ts: which names can be pages, the candidates below the content
// root, one read of a file and whether two reads saw the same bytes.
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import type { Observation } from './source-types.js';

// Node's `code` of a caught error (ENOENT, …), when it has one.
export function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

export function toPosix(relative: string): string {
  return relative.split(path.sep).join('/');
}

export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Whether a content-root-relative path (posix) can be a page: every segment
 * must not start with `.`, the name must end with `.md` and not with `~`.
 */
export function isPageCandidate(relative: string): boolean {
  const segments = relative.split('/');
  if (segments.some((segment) => segment === '' || segment.startsWith('.'))) return false;
  const name = segments[segments.length - 1];
  return name.endsWith('.md') && !name.endsWith('~');
}

/** Whether a watch event name is ignored entirely (dotfiles, editor backups). */
export function isIgnoredName(relative: string): boolean {
  const segments = relative.split('/');
  return segments.some((segment) => segment.startsWith('.')) || relative.endsWith('~');
}

/** Every page candidate below `root` as content-root-relative posix paths; null if root is missing. */
export async function listCandidates(root: string): Promise<string[] | null> {
  const found: string[] = [];
  const walk = async (directory: string, prefix: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (prefix === '') throw error;
      return; // a subdirectory vanished during the walk
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(directory, entry.name), relative);
      else if (entry.isFile() && isPageCandidate(relative)) found.push(relative);
    }
  };
  try {
    await walk(root, '');
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return null;
    throw error;
  }
  return found.sort(compareText);
}

/** One read of a file: {kind:'file', bytes, size, digest} | {kind:'missing'} | {kind:'error', code}. */
export async function observe(absolute: string): Promise<Observation> {
  try {
    const bytes = await readFile(absolute);
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    return { kind: 'file', bytes, size: bytes.length, digest };
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return { kind: 'missing' };
    return { kind: 'error', code: code ?? 'error' };
  }
}

export function sameObservation(a: Observation | undefined, b: Observation | undefined): boolean {
  if (!a || !b) return (a?.kind ?? 'missing') === (b?.kind ?? 'missing');
  if (a.kind !== b.kind) return false;
  if (a.kind === 'file' && b.kind === 'file') return a.size === b.size && a.digest === b.digest;
  if (a.kind === 'error' && b.kind === 'error') return a.code === b.code;
  return true;
}
