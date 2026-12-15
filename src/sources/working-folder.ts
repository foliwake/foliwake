// The content folder of a local Markdown source, read where it is. A folder that is not there stops the
// command: read as an empty one, its pages would be missing from `dev`, from the checks and from the
// preview without a word.
import { readdir } from 'node:fs/promises';
import path from 'node:path';

import { type SourceConfig, SourceError } from './config.js';

/** The folder a working-folder source names (absolute after loading), or null. */
const localRoot = (source: SourceConfig): string | null =>
  typeof source.settings.root === 'string' && path.isAbsolute(source.settings.root) ? source.settings.root : null;

function problemOf(code: unknown): string {
  if (code === 'ENOENT') return 'does not exist';
  if (code === 'ENOTDIR') return 'is not a folder';
  return `cannot be read (${String(code)})`;
}

/** The absolute folder of a working-folder source, or the error that names the source and the folder. */
export async function openWorkingFolder(source: SourceConfig): Promise<string> {
  const folder = localRoot(source);
  if (!folder) throw new SourceError('SOURCE_CONFIG_INVALID', `source "${source.id}" has no content folder`);
  try {
    await readdir(folder);
    return folder;
  } catch (error) {
    const problem = problemOf((error as NodeJS.ErrnoException).code); // fs/promises rejects with a system error
    const fix = 'Create the folder, or correct "settings.root" of the source.';
    const message = `source "${source.id}": the content folder ${folder} ${problem}. ${fix}`;
    const shown = `The content folder of source "${source.id}" ${problem}. ${fix}`;
    throw new SourceError('SOURCE_FOLDER_MISSING', message, shown);
  }
}
