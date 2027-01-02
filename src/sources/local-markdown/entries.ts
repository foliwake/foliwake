// What a local-markdown media handle names on disk, by the content contract's rule: exact letter case of every
// segment, real folders on the way, nothing followed. A data file, record or sidecar that is present but not a
// regular file (a symbolic link, a FIFO, a socket, a device) is offered and then refused with git-markdown's codes
// and messages, never silently skipped and never followed.
import type { Stats } from 'node:fs';
import { lstat } from 'node:fs/promises';
import path from 'node:path';

import type { FolderNames } from '../../shared/folder-names.js';

export type EntryKind = 'file' | 'link' | 'other';

/** The folder of a scan, and the names in it as far as this scan has listed them. */
export interface EntryPlace {
  root: string;
  names: FolderNames;
}

/** Why a handle cannot be read; `fix` null when there is no specific one. */
export interface PresenceProblem {
  code: string;
  message: string;
  fix: string | null;
}

/**
 * What is at exactly `relative`: a regular file, a symbolic link, some other non-folder entry, or null (nothing, or
 * a folder).
 */
export async function exactEntry({ root, names }: EntryPlace, relative: string): Promise<EntryKind | null> {
  const info = await exactStat({ root, names }, relative);
  return info && entryKindOf(info);
}

export async function exactFolder(place: EntryPlace, relative: string): Promise<boolean> {
  return (await exactStat(place, relative))?.isDirectory() === true;
}

async function exactStat({ root, names }: EntryPlace, relative: string): Promise<Stats | null> {
  let dir = root;
  const segments = relative.split('/');
  for (const [i, segment] of segments.entries()) {
    const info = await exactChild(names, dir, segment);
    if (info === null) return null;
    if (i === segments.length - 1) return info;
    if (info.isSymbolicLink() || !info.isDirectory()) return null;
    dir = path.join(dir, segment);
  }
  return null;
}

/**
 * Why readMedia refuses a handle before reading it, or null when it names a regular file. A data handle that is a
 * link or another non-regular entry gets its own refusal; anything else that is not a regular file is missing.
 */
export async function presenceProblem(
  place: EntryPlace,
  handle: string,
  image: boolean,
): Promise<PresenceProblem | null> {
  const kind = await exactEntry(place, handle);
  if (kind === 'file') return null;
  const refused = image || kind === null ? null : unreadableData(handle, kind);
  return refused ?? missing(handle, image);
}

// The lstat of `name` in `dir` when the folder lists exactly that name (letter case included); null otherwise. Most
// questions are about a file that may be there (a pointer, a record): when nothing is, no folder is listed.
async function exactChild(names: FolderNames, dir: string, name: string): Promise<Stats | null> {
  const info = await lstat(path.join(dir, name)).catch(() => null);
  if (info === null) return null;
  return (await names.isExact(dir, name)) ? info : null;
}

function entryKindOf(info: Stats): EntryKind | null {
  if (info.isSymbolicLink()) return 'link';
  if (info.isFile()) return 'file';
  return info.isDirectory() ? null : 'other';
}

// A data handle that is present but not a regular file: a link is CONTENT_DATA_NOT_FOUND, any other entry
// SOURCE_UNSUPPORTED (git-markdown's codes and messages).
function unreadableData(handle: string, kind: 'link' | 'other'): PresenceProblem {
  if (kind === 'link') {
    const message = `${handle} is a symbolic link; links are not followed`;
    return { code: 'CONTENT_DATA_NOT_FOUND', message, fix: 'Replace the link with the data file itself.' };
  }
  const message = `${handle} is not a regular file`;
  return { code: 'SOURCE_UNSUPPORTED', message, fix: 'Reference a data file of this folder.' };
}

function missing(handle: string, image: boolean): PresenceProblem {
  const code = image ? 'CONTENT_IMAGE_NOT_FOUND' : 'CONTENT_DATA_NOT_FOUND';
  const message = `${handle} does not exist (names are case-sensitive; links are not followed)`;
  return { code, message, fix: null };
}
