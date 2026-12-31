// The mark that this engine makes in the state folder of a site when it creates the site: `<stateDir>/new-site.json`.
// It is the only proof that a site has no time before; what an operation looks like, or how old it is, proves nothing.
// It names the site and the folder, so a copied or restored folder has no valid one, and it can be used once: whoever
// uses it removes it first.
import { randomBytes } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

export const NEW_SITE_FILE = 'new-site.json';
const SCHEMA = 'new-site/1';

const markOf = (stateDir: string): string => path.join(stateDir, NEW_SITE_FILE);

/** The folder itself: its path, and the number that the disk gave it. */
function placeOf(stateDir: string): string {
  const folder = realpathSync(stateDir);
  return `${statSync(folder, { bigint: true }).ino} ${folder}`;
}

/** Whether nothing is there yet: only then can a site that is created now be new. */
export function isUnusedFolder(stateDir: string): boolean {
  try {
    return readdirSync(stateDir).length === 0;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/** Marks the site as new. The caller creates it at this moment, and found its folder unused. */
export function markNewSite(stateDir: string, site: string): void {
  mkdirSync(stateDir, { recursive: true });
  const partial = `${markOf(stateDir)}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(partial, `${JSON.stringify({ schema: SCHEMA, site, place: placeOf(stateDir) })}\n`);
    renameSync(partial, markOf(stateDir));
  } finally {
    rmSync(partial, { force: true });
  }
}

export const removeNewSiteMark = (stateDir: string): void => rmSync(markOf(stateDir), { force: true });

function isValid(text: string, stateDir: string, site: string): boolean {
  const mark = JSON.parse(text) as Record<string, unknown> | null;
  return mark?.schema === SCHEMA && mark.site === site && mark.place === placeOf(stateDir);
}

/** Uses the mark up; whether it was a valid one. Of two processes only one removes the file, and has it. */
export function takeNewSiteMark(stateDir: string, site: string): boolean {
  const file = markOf(stateDir);
  try {
    const text = readFileSync(file, 'utf8');
    rmSync(file); // throws when another process was first
    return isValid(text, stateDir, site);
  } catch {
    return false;
  }
}
