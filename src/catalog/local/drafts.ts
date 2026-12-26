// The drafts that the pages of a build name, read and checked as an original is before it is stored
// (docs/contracts/media-catalog.md §6.3): one still picture, decoded whole, within the limit of an original. One of
// these lives as long as the dev server. A file is read again only when it changed, and one that no page names never.
import { type BigIntStats, constants } from 'node:fs';
import { type FileHandle, lstat, open } from 'node:fs/promises';
import path from 'node:path';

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
  DRAFTS_FOLDER,
  claimsOn,
  extensionOfDraft,
  isNamedExactly,
  isTakenFormat,
  listDrafts,
} from './draft-files.js';

/** A draft that can be shown. */
export interface DraftPicture {
  kind: 'picture';
  /** Below the code root: `.foliwake/drafts/signs/left-arm.png`. */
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

const shownFile = (file: string): string => path.posix.join(DRAFTS_FOLDER, file);

const bad = (file: string, message: string, fix: string): BadDraft => ({ kind: 'bad', file, message, fix });

const NO_LINKS = 'Put the picture itself there: a link is not followed.';

/** Why what claims `name` is no draft of it, before a file is opened; null when it may be one. */
function claimProblem(name: string, { files, closed }: DraftClaim): BadDraft | null {
  if (closed !== null) {
    const at = shownFile(closed.file);
    if (closed.why === 'link') return bad(at, `${at} is a link, not a folder.`, NO_LINKS);
    return bad(at, `The folder ${at} cannot be read.`, 'Allow yourself to read it.');
  }
  const [first] = files as [DraftFile];
  const at = shownFile(first.file);
  if (files.length > 1) {
    const all = files.map(({ file }) => shownFile(file)).join(', ');
    return bad(at, `${files.length} files are a draft of ${JSON.stringify(name)}: ${all}.`, 'Keep one of them.');
  }
  if (!isTakenFormat(first.file)) {
    const format = extensionOfDraft(first.file).slice(1).toUpperCase();
    return bad(at, `${at} is a picture of the format ${format}, which no page shows.`, 'Export it as PNG or JPEG.');
  }
  if (first.isLink) return bad(at, `${at} is a link, not a picture.`, NO_LINKS);
  if (isNamedExactly(first)) return null;
  const right = shownFile(`${name}${extensionOfDraft(first.file)}`);
  return bad(at, `${at} is not named as its reference is written.`, `Rename it to ${right}.`);
}

/** Two changes this close together may carry the same time on some file systems. */
const SETTLED_AFTER_MS = 50;

/** What is another text once the file changed. */
const stateOf = ({ dev, ino, size, mtimeNs, ctimeNs }: BigIntStats): string =>
  `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;

/** Runs `work` with the open file; a link that took its place is an error. */
async function withFile<T>(file: string, work: (handle: FileHandle) => Promise<T>): Promise<T> {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    return await work(handle);
  } finally {
    await handle.close();
  }
}

async function bytesAgain(file: string, sha256: string): Promise<Buffer> {
  const bytes = await withFile(file, (handle) => handle.readFile());
  if (sha256Hex(bytes) !== sha256) throw new Error('the draft was changed after its page was made');
  return bytes;
}

const STILL_FIX = 'Save one frame as a still picture.';

/** The draft in a file that is named as it has to be; throws when its check did not end. */
async function pictureIn(file: string, shown: string, bytes: Buffer): Promise<Draft> {
  const format = formatOf(imageKind, extensionOfDraft(shown))!; // isTakenFormat
  const check = await checkFormat({ format, label: shown }, bytesReader(bytes), memorySource(bytes));
  if (!check.ok) return bad(shown, check.message, check.code === 'FILE_ORIGINAL_ANIMATED' ? STILL_FIX : check.fix);
  const { width, height } = check.facts!.image!;
  const sha256 = sha256Hex(bytes);
  const version = { sha256, ext: format.ext.slice(1), kind: 'image', bytes: bytes.length, class: 'private' as const };
  return { kind: 'picture', file: shown, version, size: { width, height }, read: () => bytesAgain(file, sha256) };
}

/** A draft, and whether the file will still give it as long as it has this state. */
interface ReadDraft {
  draft: Draft;
  isSettled: boolean;
}

function tooLarge(shown: string, size: number): BadDraft {
  const message = `${shown} is ${sizeText(size)}; a picture of the catalog is at most ${sizeText(ORIGINAL_MAX_BYTES)}.`;
  return bad(shown, message, imageKind.tooLargeFix);
}

async function readDraft(file: string, shown: string): Promise<ReadDraft> {
  return withFile(file, async (handle) => {
    const before = await handle.stat({ bigint: true });
    const isSettled = Date.now() - Number(before.ctimeMs) > SETTLED_AFTER_MS;
    if (before.size > ORIGINAL_MAX_BYTES) return { draft: tooLarge(shown, Number(before.size)), isSettled };
    const bytes = await handle.readFile();
    const isWhole = stateOf(await handle.stat({ bigint: true })) === stateOf(before);
    return { draft: await pictureIn(file, shown, bytes), isSettled: isSettled && isWhole };
  });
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

/** A file that gave no verdict now: it is asked again at the next build. */
function unread(shown: string, error: unknown): BadDraft {
  if (error instanceof CheckUnfinished) {
    const fix = 'Load the page again when the computer is less busy.';
    return bad(shown, `${shown} is not checked: ${error.message}.`, fix);
  }
  const code = (error as NodeJS.ErrnoException).code;
  if (code === undefined) throw error;
  return bad(shown, `${shown} cannot be read (${code}).`, 'Save it again as a file you may read.');
}

export function localDrafts(codeRoot: string): DraftSource {
  /** What each file gave, with its state then. */
  const known = new Map<string, { state: string; read: Promise<ReadDraft> }>();

  async function draftAt({ file }: DraftFile): Promise<Draft> {
    const shown = shownFile(file);
    const absolute = path.join(codeRoot, shown);
    const state = stateOf(await lstat(absolute, { bigint: true }));
    const before = known.get(absolute);
    if (before?.state === state) return (await before.read).draft;
    const read = readDraft(absolute, shown);
    known.set(absolute, { state, read });
    const forget = () => known.get(absolute)?.read === read && known.delete(absolute);
    const { draft, isSettled } = await read.catch((error: unknown) => {
      forget();
      throw error;
    });
    if (!isSettled) forget();
    return draft;
  }

  /** The draft of a file, null when it is gone; one that cannot be read is a bad one. */
  async function draftOf(file: DraftFile): Promise<Draft | null> {
    try {
      return await draftAt(file);
    } catch (error) {
      const isGone = (error as NodeJS.ErrnoException).code === 'ENOENT';
      return isGone ? null : unread(shownFile(file.file), error);
    }
  }

  return {
    async read(names) {
      const claims = claimsOn(names, await listDrafts(codeRoot));
      const found = new Map<string, Draft>();
      await eachOf([...claims], async ([name, claim]) => {
        const draft = claimProblem(name, claim) ?? (await draftOf(claim.files[0]!));
        if (draft !== null) found.set(name, draft);
      });
      // In the order asked for, whichever was read first.
      return new Map(names.flatMap((name) => (found.has(name) ? [[name, found.get(name)!] as const] : [])));
    },
  };
}
