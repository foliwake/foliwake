// What `foliwake dev` says at its start about the folder of draft pictures (docs/contracts/media-catalog.md §6.3).
import { existsSync, lstatSync } from 'node:fs';

import { type DraftsFolder, listDrafts } from '../../catalog/index.js';

export interface DraftsLines {
  notes: string[];
  warnings: string[];
}

const SETTING = '"draftPicturesDir"';
const EXAMPLE = 'signs/arm.png there is shown for asset:signs/arm, here only';

/** The folder that the configuration names: always told, since nothing is shown from any other place. */
function namedLines({ path: folder }: DraftsFolder): DraftsLines {
  const info = lstatSync(folder, { throwIfNoEntry: false });
  if (info?.isDirectory()) return { notes: [`Draft pictures: ${folder}  (${EXAMPLE})`], warnings: [] };
  if (info === undefined) return { notes: [`Draft pictures: ${folder}  (not there yet; ${EXAMPLE})`], warnings: [] };
  const what = info.isSymbolicLink() ? 'a link, which is not followed' : 'no folder';
  return { notes: [], warnings: [`Draft pictures: none are shown. ${folder}, named by ${SETTING}, is ${what}.`] };
}

/** The usual place, when something is there. */
function usualLines({ path: folder }: DraftsFolder): DraftsLines {
  return { notes: existsSync(folder) ? [`Draft pictures: ${folder}  (${EXAMPLE})`] : [], warnings: [] };
}

/** Pictures at the usual place while the configuration names another one. */
function leftLines(former: DraftsFolder | null): string[] {
  if (former === null) return [];
  const { files, closed } = listDrafts(former);
  if (files.length + closed.length === 0) return [];
  const what = closed.length === 0 ? `${files.length} draft picture(s)` : 'Draft pictures';
  return [`${what} left in ${former.path}: not shown, since ${SETTING} names another folder. Move them there.`];
}

export function draftsLines(drafts: DraftsFolder, former: DraftsFolder | null): DraftsLines {
  const { notes, warnings } = drafts.isNamed ? namedLines(drafts) : usualLines(drafts);
  return { notes, warnings: [...warnings, ...leftLines(former)] };
}
