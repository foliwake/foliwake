// Where the drafts of pictures of a project are (docs/contracts/media-catalog.md §6.3): below its code root, or in the
// folder that its configuration names. This is the one place that decides it. `foliwake dev` and, through the local
// runtime, the open CLI take the record made here and build no path of their own.
import { realpathSync } from 'node:fs';
import path from 'node:path';

import { BRAND } from '@foliwake/release-formats/brand';

/** The usual place, below the code root. */
const USUAL_STEPS = [BRAND.stateDirName, 'drafts'];

/** A place on the way to a draft. */
export interface DraftStep {
  /** Absolute. */
  path: string;
  /** As messages name it: from the folder that was asked from, `/`-separated. */
  shown: string;
}

/** The drafts folder of a project; it need not exist. */
export interface DraftsFolder extends DraftStep {
  /** The steps that may be no link, the folder itself last. What is above them may be behind one. */
  guarded: DraftStep[];
  /** Whether the configuration names it. */
  isNamed: boolean;
}

/** What of a site decides where its drafts are. */
export interface DraftsOwner {
  codeRoot: string;
  /** The folder of the setting, absolute; absent: the usual place. */
  draftPicturesDir?: string | undefined;
}

function stepAt(absolute: string, from: string): DraftStep {
  const relative = path.relative(from, absolute).split(path.sep).join('/');
  return { path: absolute, shown: relative || '.' };
}

/** The usual place: no link from the code root down. */
function usualFolder(codeRoot: string, from: string): DraftsFolder {
  const guarded = USUAL_STEPS.map((_, index) => {
    const steps = USUAL_STEPS.slice(0, index + 1);
    return stepAt(path.join(path.resolve(codeRoot), ...steps), from);
  });
  return { ...guarded.at(-1)!, guarded, isNamed: false };
}

/** The drafts folder of a site, named in messages from the folder `from`. */
export function draftsFolderOf({ codeRoot, draftPicturesDir }: DraftsOwner, from = codeRoot): DraftsFolder {
  const usual = usualFolder(codeRoot, from);
  if (draftPicturesDir === undefined || draftPicturesDir === usual.path) return usual;
  const named = stepAt(draftPicturesDir, from);
  return { ...named, guarded: [named], isNamed: true };
}

const realOf = (folder: string): string | null => {
  try {
    return realpathSync(folder);
  } catch {
    return null; // not there, or not to be read: it is no other folder's double
  }
};

/** The usual place of a site whose configuration names another folder: what is left there is not shown. Else null. */
export function formerDraftsOf(owner: DraftsOwner, from = owner.codeRoot): DraftsFolder | null {
  const now = draftsFolderOf(owner, from);
  if (!now.isNamed) return null;
  const usual = usualFolder(owner.codeRoot, from);
  const real = realOf(usual.path);
  return real !== null && real === realOf(now.path) ? null : usual;
}
