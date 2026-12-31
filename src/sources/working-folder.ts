// The content folder of a local Markdown source, read where it is. A folder that is not there stops the
// command: read as an empty one, its pages would be missing from `dev`, from the checks and from the
// preview without a word.
import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';

import { UnreadableTree, copyTree, isOutOfHandles } from '../shared/copy-tree.js';
import { type SourceConfig, SourceError } from './config.js';

/** The folder a working-folder source names (absolute after loading), or null. */
const localRoot = (source: SourceConfig): string | null =>
  typeof source.settings.root === 'string' && path.isAbsolute(source.settings.root) ? source.settings.root : null;

const POINT_AT_A_FOLDER = 'Create the folder, or correct "settings.root" of the source.';
const LET_IT_BE_READ = 'Let the account that runs this command read the folder, or correct "settings.root".';

// fs/promises rejects with a system error.
const codeOf = (error: unknown): unknown => (error as NodeJS.ErrnoException).code;

function problemOf(code: unknown): { problem: string; fix: string } {
  if (code === 'ENOENT') return { problem: 'does not exist', fix: POINT_AT_A_FOLDER };
  if (code === 'ENOTDIR') return { problem: 'is not a folder', fix: POINT_AT_A_FOLDER };
  return { problem: `cannot be read (${String(code)})`, fix: LET_IT_BE_READ };
}

/** `message` names the folder, for whoever runs the command; `shown` is for answers that leave this computer. */
function folderError(source: SourceConfig, folder: string, error: unknown): SourceError {
  if (isOutOfHandles(error)) throw error; // says nothing about the folder
  const { problem, fix } = problemOf(codeOf(error));
  const message = `source "${source.id}": the content folder ${folder} ${problem}. ${fix}`;
  const shown = `The content folder of source "${source.id}" ${problem}. ${fix}`;
  return new SourceError('SOURCE_FOLDER_MISSING', message, shown);
}

/**
 * What tells one state of a file of a working folder from another without reading it: its file number, size and
 * times. Null for a path that is not plain names, and for one that leads to nothing.
 */
export async function workingFileStamp(source: SourceConfig, relative: string): Promise<number[] | null> {
  const folder = localRoot(source);
  const names = relative.split('/');
  const plain = !relative.includes('\\') && names.every((name) => name !== '' && !name.startsWith('.'));
  if (!folder || !plain) return null;
  const info = await lstat(path.join(folder, ...names)).catch(() => null);
  return info && [info.ino, info.size, info.mtimeMs, info.ctimeMs];
}

/** The absolute folder of a working-folder source, or the error that names the source and the folder. */
export async function openWorkingFolder(source: SourceConfig): Promise<string> {
  const folder = localRoot(source);
  if (!folder) throw new SourceError('SOURCE_CONFIG_INVALID', `source "${source.id}" has no content folder`);
  try {
    await readdir(folder);
    return folder;
  } catch (error) {
    throw folderError(source, folder, error);
  }
}

/**
 * Copies the folder of a working-folder source into `target`; a part of it that is gone or unreadable stops it. The
 * files it copied, relative to the folder.
 */
export async function copyWorkingFolder(source: SourceConfig, target: string): Promise<string[]> {
  const folder = await openWorkingFolder(source);
  const real = await realpath(folder).catch((error: unknown) => {
    throw folderError(source, folder, error);
  });
  try {
    return await copyTree(real, target);
  } catch (error) {
    if (!(error instanceof UnreadableTree)) throw error;
    await openWorkingFolder(source); // the folder itself is gone: said as that
    const part = `a file or folder in it could not be read (${error.code})`;
    const fix = 'Try again; if it stays, let the account that runs this command read it.';
    const message = `source "${source.id}": ${part}: ${folder}. ${fix}`;
    const shown = `The content folder of source "${source.id}": ${part}. ${fix}`;
    throw new SourceError('SOURCE_FOLDER_MISSING', message, shown);
  }
}
