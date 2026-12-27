// The drafts that the pages of a build name, read and checked as an original is before it is stored
// (docs/contracts/media-catalog.md §6.3): one still picture, decoded whole, within the limit of an original. One of
// these lives as long as the dev server. A file is read again only when it changed, and one that no page names never.
import type { AssetVersion } from '../../content/page-assets.js';
import { bytesReader } from '../../files/byte-reader.js';
import { memorySource } from '../../files/byte-source.js';
import { checkFormat } from '../../files/check-format.js';
import { CheckUnfinished } from '../../files/check-pool/unfinished.js';
import { imageKind } from '../../files/image.js';
import { formatOf } from '../../files/kinds.js';
import { sizeText } from '../../files/size-limits.js';
import { ORIGINAL_MAX_BYTES } from '../../files/upload/originals.js';
import { sha256Hex } from '../../shared/canonical.js';
import {
  type DraftClaim,
  type DraftFile,
  claimsOn,
  extensionOfDraft,
  isTakenFormat,
  listDrafts,
} from './draft-files.js';
import { DraftUnreachable, type Obstacle, readBelow } from './draft-path.js';
import type { DraftsFolder } from './drafts-folder.js';

/** A draft that can be shown. */
export interface DraftPicture {
  kind: 'picture';
  /** As messages name it: `.foliwake/drafts/signs/left-arm.png`. */
  file: string;
  version: AssetVersion;
  size: { width: number; height: number };
  /** The same bytes again; an error when the file has others now. */
  read(): Promise<Buffer>;
}

/** What claims a name and cannot be shown for it. */
export interface BadDraft {
  kind: 'bad';
  file: string;
  message: string;
  fix: string;
}

export type Draft = DraftPicture | BadDraft;

/** The drafts of a project, as a build asks for them. */
export interface DraftSource {
  /** The drafts of these item paths, by path; one without a draft is left out. */
  read(names: readonly string[]): Promise<ReadonlyMap<string, Draft>>;
}

const bad = (file: string, message: string, fix: string): BadDraft => ({ kind: 'bad', file, message, fix });

const NO_LINKS = 'Put the picture itself there: a link is not followed.';
const NO_FOLDER = 'Make it a folder, or name another one as `draftPicturesDir` in the project configuration.';

/** Why what claims `name` is no draft of it, before a file is opened; null when it may be one. */
function claimProblem(drafts: DraftsFolder, name: string, { files, closed }: DraftClaim): BadDraft | null {
  if (closed !== null) {
    const { file, why } = closed;
    if (why === 'link') return bad(file, `${file} is a link, or behind one.`, NO_LINKS);
    if (why === 'no-folder') return bad(file, `${file} is no folder of drafts.`, NO_FOLDER);
    return bad(file, `The folder ${file} cannot be read.`, 'Allow yourself to read it.');
  }
  const [{ file, isExact, kind }] = files as [DraftFile];
  if (files.length > 1) {
    const all = files.map((each) => each.file).join(', ');
    return bad(file, `${files.length} files are a draft of ${JSON.stringify(name)}: ${all}.`, 'Keep one of them.');
  }
  if (!isTakenFormat(file)) {
    const format = extensionOfDraft(file).slice(1).toUpperCase();
    return bad(file, `${file} is a picture of the format ${format}, which no page shows.`, 'Export it as PNG or JPEG.');
  }
  if (kind === 'link') return bad(file, `${file} is a link, not a picture.`, NO_LINKS);
  if (isExact) return null;
  const right = `${drafts.shown}/${name}${extensionOfDraft(file)}`;
  return bad(file, `${file} is not named as its reference is written.`, `Rename it to ${right}.`);
}

/** Two changes this close together may carry the same time on some file systems. */
export const SETTLED_AFTER_MS = 50;

const STILL_FIX = 'Save one frame as a still picture.';

/** The draft in the bytes of a file; throws when their check did not end. */
async function pictureIn(drafts: DraftsFolder, file: string, bytes: Buffer): Promise<Draft> {
  const format = formatOf(imageKind, extensionOfDraft(file))!; // isTakenFormat
  const check = await checkFormat({ format, label: file }, bytesReader(bytes), memorySource(bytes));
  if (!check.ok) return bad(file, check.message, check.code === 'FILE_ORIGINAL_ANIMATED' ? STILL_FIX : check.fix);
  const { width, height } = check.facts!.image!;
  const sha256 = sha256Hex(bytes);
  const version = { sha256, ext: format.ext.slice(1), kind: 'image', bytes: bytes.length, class: 'private' as const };
  const read = async () => {
    const again = await readBelow(drafts, file, version.bytes);
    if (sha256Hex(again.bytes) !== sha256) throw new DraftUnreachable('changed', file);
    return again.bytes;
  };
  return { kind: 'picture', file, version, size: { width, height }, read };
}

/** How many files are read and checked at once: each is held in memory while it is. */
const AT_ONCE = 4;

/** Runs `work` for every one of `all`, a few at a time. */
async function eachOf<T>(all: readonly T[], work: (one: T) => Promise<void>): Promise<void> {
  const rest = all.values();
  const lane = async () => {
    for (const one of rest) await work(one);
  };
  await Promise.all(Array.from({ length: AT_ONCE }, lane));
}

const TOO_LARGE = `A picture of the catalog is at most ${sizeText(ORIGINAL_MAX_BYTES)}`;

/** What is said of a file that cannot be read as a draft. */
const OBSTACLES: Readonly<Record<Exclude<Obstacle, 'gone'>, [string, string]>> = {
  link: ['is a link', NO_LINKS],
  'no-file': ['is no regular file', 'Put the picture itself there.'],
  'too-large': [`is too large. ${TOO_LARGE}`, imageKind.tooLargeFix],
  changed: ['changed while it was read', 'Load the page again.'],
};

/** A file that gave no draft now, as an error of its name; null: it is gone. It is asked again at the next build. */
function unread(file: string, error: unknown): BadDraft | null {
  if (error instanceof DraftUnreachable) {
    if (error.why === 'gone') return null;
    const [says, fix] = OBSTACLES[error.why];
    return bad(file, `${error.at} ${says}.`, fix);
  }
  if (error instanceof CheckUnfinished) {
    const fix = 'Load the page again when the computer is less busy.';
    return bad(file, `${file} is not checked: ${error.message}.`, fix);
  }
  const code = (error as NodeJS.ErrnoException).code;
  if (code === undefined) throw error;
  return bad(file, `${file} cannot be read (${code}).`, 'Save it again as a file you may read.');
}

export function localDrafts(drafts: DraftsFolder): DraftSource {
  /** What each file gave, with its state then. */
  const known = new Map<string, { state: string; draft: Promise<Draft> }>();

  async function readDraft({ file, state, changedMs }: DraftFile): Promise<Draft> {
    const isSettled = Date.now() - changedMs > SETTLED_AFTER_MS;
    const { bytes, state: readState } = await readBelow(drafts, file, ORIGINAL_MAX_BYTES);
    const draft = await pictureIn(drafts, file, bytes);
    if (!isSettled || readState !== state) known.delete(file);
    return draft;
  }

  async function draftOf(listed: DraftFile): Promise<Draft | null> {
    const { file, state } = listed;
    const before = known.get(file);
    const draft = before?.state === state ? before.draft : readDraft(listed);
    known.set(file, { state, draft });
    try {
      return await draft;
    } catch (error) {
      known.delete(file);
      return unread(file, error);
    }
  }

  return {
    async read(names) {
      const claims = claimsOn(names, listDrafts(drafts));
      const found = new Map<string, Draft>();
      await eachOf([...claims], async ([name, claim]) => {
        const draft = claimProblem(drafts, name, claim) ?? (await draftOf(claim.files[0]!));
        if (draft !== null) found.set(name, draft);
      });
      // In the order asked for, whichever was read first.
      return new Map(names.flatMap((name) => (found.has(name) ? [[name, found.get(name)!] as const] : [])));
    },
  };
}
