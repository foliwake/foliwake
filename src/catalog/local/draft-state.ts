// What a draft is beside the answer of the catalog (docs/contracts/media-catalog.md §6.3). Its bytes are compared, by
// SHA-256 and canonical extension, with the versions of the item of its name: a file with the bytes of one of them is a
// copy, and the page shows what the catalog shows now. An answer is of one server and one site, and a build has one.
import { megabytes, restoreCommand } from '../asset-problems.js';
import type { VersionFile } from '../asset-facts.js';
import { PICTURE_KIND } from '../rules/kinds.js';
import type { Draft, DraftPicture } from './drafts.js';
import type { Answer } from './question.js';
import type { LocalAsset } from './server.js';

/**
 * `new`: the catalog has no such name. `different`: the item has other bytes in every version. `earlier`: the bytes of
 * an earlier version. `current`: those the catalog shows. `unverified`: nobody could tell. `invalid`: it is an error.
 */
export type DraftState = 'new' | 'different' | 'earlier' | 'current' | 'unverified' | 'invalid';

export interface JudgedDraft {
  /** The item path: `signs/left-arm`. */
  name: string;
  /** As messages name it. */
  file: string;
  state: DraftState;
  /** The state in words, for the author. */
  says: string;
  /** What to do about an invalid one. */
  fix: string | null;
  /** The picture the page shows; null: the draft is invalid, or the catalog's own picture is shown. */
  shows: DraftPicture | null;
  /** The item of this name; null: there is none; undefined: nobody could tell. */
  item: LocalAsset | null | undefined;
}

type Verdict = Omit<JudgedDraft, 'name' | 'file'>;

const isSameFile = (a: Pick<VersionFile, 'sha256' | 'ext'>, b: Pick<VersionFile, 'sha256' | 'ext'>): boolean =>
  a.sha256 === b.sha256 && a.ext === b.ext;

const invalid = (says: string, fix: string, item?: LocalAsset | null): Verdict => ({
  state: 'invalid',
  ...{ says, fix, shows: null, item },
});

function besideItem(draft: DraftPicture, item: LocalAsset): Verdict {
  const { version } = draft;
  // First: a restored picture is the current version and an earlier one.
  if (isSameFile(item.version, version)) {
    const says = `matches version ${item.n}, the current one`;
    return { state: 'current', says, fix: null, shows: null, item };
  }
  if (item.versions === undefined) {
    const says = 'not verified: the server does not tell the versions of a picture';
    return { state: 'unverified', says, fix: null, shows: draft, item };
  }
  const earlier = item.versions.findLast((each) => isSameFile(each, version));
  if (earlier === undefined && item.versionsComplete === false) {
    const says = `not verified: the server tells only the newest ${item.versions.length} versions of this picture`;
    return { state: 'unverified', says, fix: null, shows: draft, item };
  }
  if (earlier === undefined) {
    const says = `different from version ${item.n}, which the media catalog shows`;
    return { state: 'different', says, fix: null, shows: draft, item };
  }
  const says = `matches version ${earlier.n}; the page shows version ${item.n}. Restore a version in the media catalog`;
  return { state: 'earlier', says, fix: null, shows: null, item };
}

function verdictOn(name: string, draft: DraftPicture, answer: Answer): Verdict {
  if (answer.kind === 'untold') {
    const says = 'not verified: the media catalog gave no answer';
    return { state: 'unverified', says, fix: null, shows: draft, item: undefined };
  }
  const item = answer.names.get(name)?.item ?? null;
  if (item !== null && item.version.kind !== PICTURE_KIND) {
    const says = `${draft.file} has the name of a file in the media catalog that is no picture (${item.version.kind}).`;
    return invalid(says, 'Give the file and the reference a new name.', item);
  }
  if (item?.isTrashed) {
    const says = `${draft.file} has the name of a picture that is in the trash of the media catalog.`;
    return invalid(says, `Restore it: \`${restoreCommand(name)}\`. Or give the file a new name.`, item);
  }
  if (item !== null && item.path !== name) {
    const says = `${draft.file} has a former name: the picture is ${JSON.stringify(item.path)} in the media catalog now.`;
    return invalid(says, `Name the file and the reference \`asset:${item.path}\`, or choose a new name.`, item);
  }
  const beside: Verdict =
    item === null
      ? { state: 'new', says: 'new: not in the media catalog', fix: null, shows: draft, item }
      : besideItem(draft, item);
  const { bytes } = draft.version;
  if (beside.shows === null || bytes <= answer.maxBytes) return beside;
  const says = `${draft.file} is ${megabytes(bytes)}; the site takes images of at most ${megabytes(answer.maxBytes)}.`;
  return invalid(says, 'Export the image at a smaller size.', item);
}

/** The draft of an item path beside what the catalog told about that path. */
export function judged(name: string, draft: Draft, answer: Answer): JudgedDraft {
  const { file } = draft;
  const verdict = draft.kind === 'bad' ? invalid(draft.message, draft.fix) : verdictOn(name, draft, answer);
  return { name, file, ...verdict };
}
