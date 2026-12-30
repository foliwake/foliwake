// Where a fetched copy lies until it is whole: a private folder beside the target, with a random name, made by this run
// alone. A folder that is there already is never used, changed or emptied, whatever its name: a run that was killed
// leaves one, and it is only told, with its size, for a person to delete.
import { lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';

import { giveToOwnerOf } from '../owner.js';

const startOf = (file: string): string => `.${path.basename(file)}.fetching-`;

/** Runs `work` with a new private folder beside `file`; it is gone afterwards. */
export async function withFolderBeside<T>(file: string, work: (folder: string) => Promise<T>): Promise<T> {
  const parent = path.dirname(file);
  const folder = mkdtempSync(path.join(parent, startOf(file)));
  try {
    giveToOwnerOf(parent, folder);
    return await work(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** The bytes of the files right in `folder`; links are not followed. */
function bytesIn(folder: string): number {
  const sizes = readdirSync(folder).map((name) => lstatSync(path.join(folder, name)).size);
  return sizes.reduce((sum, size) => sum + size, 0);
}

function describe(folder: string): string {
  try {
    return `${folder} (${bytesIn(folder)} bytes)`;
  } catch {
    return folder;
  }
}

/** What earlier runs for `file` left, or others that run now still use: null, or a sentence with each folder. */
export function leftBeside(file: string): string | null {
  const parent = path.dirname(file);
  const isLeft = (name: string) => name.startsWith(startOf(file)) && name.length === startOf(file).length + 6;
  const folders = readdirSync(parent, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  const left = folders.map(({ name }) => name).filter(isLeft);
  if (left.length === 0) return null;
  const named = left.map((name) => describe(path.join(parent, name))).join(', ');
  return `An earlier run left ${named}: if no other run is at work there, delete it. It can hold secrets, decrypted.`;
}
