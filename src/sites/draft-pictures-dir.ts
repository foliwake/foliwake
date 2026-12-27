// The setting `draftPicturesDir` of a site in a project file: the folder of its draft pictures, in the place of
// `.foliwake/drafts` below the code root (catalog/local/drafts-folder.ts decides where they are). It is of a computer
// with working files; a server that keeps its sites in a database never needs it and refuses it.
import path from 'node:path';

import { CODE_ROOTS } from '../publish/git.js';
import { LOCAL_MARKDOWN_ID } from '../sources/local-markdown/index.js';
import { realPlace } from './real-place.js';
import type { Site } from './config-types.js';

const KEY = '"draftPicturesDir"';

/** The problem of the value as it is written. */
export function draftPicturesDirProblems(value: unknown): string[] {
  if (value === undefined || (typeof value === 'string' && value.trim() !== '')) return [];
  return [`${KEY} must name a folder, for example "../content/.foliwake/drafts"`];
}

/** The steps from `outer` down to `inner`; null when it is not there or below it. */
function stepsInto(outer: string, inner: string): string[] | null {
  const relative = path.relative(outer, inner);
  if (relative === '') return [];
  const steps = relative.split(path.sep);
  return path.isAbsolute(relative) || steps[0] === '..' ? null : steps;
}

const isHidden = (step: string): boolean => step.startsWith('.');

/** A folder of the project that is not to be mixed with the drafts, and what it is called in a message. */
interface OtherFolder {
  root: string;
  what: string;
}

const contentFolders = ({ sources }: Site): OtherFolder[] =>
  sources
    .filter(({ plugin, settings }) => plugin === LOCAL_MARKDOWN_ID && typeof settings.root === 'string')
    .map(({ id, settings }) => ({ root: String(settings.root), what: `the content source "${id}"` }));

/** Why the pictures in `folder` would be taken for something else, or other pictures for drafts; null: they are not. */
function mixProblem(folder: string, site: Site, contents: OtherFolder[], codeRoot: string): string | null {
  const around = [...contents, { root: codeRoot, what: 'the site code' }].find(({ root }) => stepsInto(folder, root));
  if (around) return `holds ${around.what}, whose pictures would be taken for drafts; name a folder of its own`;
  const inside = contents.find(({ root }) => stepsInto(root, folder)?.some(isHidden) === false);
  if (inside) {
    const fix = 'name a hidden folder there, for example ".foliwake/drafts", which sources pass over';
    return `is inside ${inside.what}, so its pictures could be taken for content; ${fix}`;
  }
  const [first = ''] = stepsInto(codeRoot, folder) ?? [];
  if (!CODE_ROOTS.includes(first)) return null;
  return `is inside ${first}/ of the site code, which is released, and drafts never are; name a folder outside of it`;
}

/** The problem of the folder of one site, by the paths as they are written and by where they really are. */
async function placeProblem(site: Site, folder: string): Promise<string | null> {
  const contents = contentFolders(site);
  const asWritten = mixProblem(folder, site, contents, site.codeRoot);
  if (asWritten !== null) return asWritten;
  const real = contents.map(async ({ root, what }) => ({ root: await realPlace(root), what }));
  return mixProblem(await realPlace(folder), site, await Promise.all(real), await realPlace(site.codeRoot));
}

/** The problems of the folders that the sites name. `inDatabase`: the sites are those of a server. */
export async function draftPlaceProblems(sites: Iterable<Site>, inDatabase: boolean): Promise<string[]> {
  const problems: string[] = [];
  for (const site of sites) {
    const folder = site.draftPicturesDir;
    if (folder === undefined) continue;
    const ofComputer = 'is a setting of a project file on a computer with working files; a server does not keep it';
    const problem = inDatabase ? ofComputer : await placeProblem(site, folder);
    if (problem !== null) problems.push(`site "${site.id}": ${KEY} ${inDatabase ? '' : `(${folder}) `}${problem}`);
  }
  return problems;
}
