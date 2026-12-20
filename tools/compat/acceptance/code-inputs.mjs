// The input files of a code release, read from a code folder instead of a Git commit: the same paths
// `code prepare` captures (publish/git.ts), so a built folder that is not committed (a site whose code is
// generated) can be compared too. Regular files only, like the Git capture: links are not inputs.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

/** The entries of a code folder; a missing folder has none, any other error stops the run. */
async function entriesOf(folder) {
  try {
    return await readdir(folder, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

async function filesUnder(root, relative) {
  const entries = await entriesOf(path.join(root, relative));
  const found = [];
  for (const entry of entries) {
    const child = `${relative}/${entry.name}`;
    if (entry.isDirectory()) found.push(...(await filesUnder(root, child)));
    else if (entry.isFile()) found.push(child);
  }
  return found;
}

async function rootFiles(root, names) {
  const entries = await readdir(root, { withFileTypes: true });
  return entries.filter((entry) => entry.isFile() && names.includes(entry.name)).map((entry) => entry.name);
}

/** Captured inputs of `codeRoot` (posix path → bytes, sorted), as the engine's `git` module selects them. */
export async function codeInputs(codeRoot, git) {
  const candidates = [...(await rootFiles(codeRoot, git.CODE_ROOT_FILES))];
  for (const folder of git.CODE_ROOTS) candidates.push(...(await filesUnder(codeRoot, folder)));
  const files = new Map();
  for (const file of candidates.filter(git.isCapturedInput).sort()) {
    files.set(file, await readFile(path.join(codeRoot, ...file.split('/'))));
  }
  return files;
}
