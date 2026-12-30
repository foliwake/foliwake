// What a client declares of a file for the media catalog (docs/contracts/media-catalog.md §8.1, files-api.md "Files of
// the media catalog"), apart from the data files of sources (declared.ts): `files.allow` is about pages and is not
// asked, so a site without the `files` setting takes them too, but for a kind that says so of itself (a video: its
// first item cannot be read by an older engine). The ceilings of the installation hold on every site.
//
// The declared extension says what the caller wants, and nothing else is ever tried: `fwdl` is a file that is only
// downloaded, of any content; every other extension is of a format the engine knows, and the file has to pass its
// check. A refusal of such a file names the way out, which is the caller's to take.
import { DOWNLOAD_ONLY_EXTENSION, isDownloadOnly } from '@foliwake/release-formats/download-only';

import { DOWNLOAD_MAX_BYTES } from '../limits.js';
import {
  type DataSettings,
  type FileFormat,
  type FileKind,
  formatOf,
  kindFor,
  kindForAny,
  originalKindFor,
} from '../kinds.js';
import {
  type FileCeilings,
  type KindLimit,
  DEFAULT_FILE_CEILINGS,
  kindLimitOf,
  limitOf,
  sizeText,
} from '../size-limits.js';
import type { UploadPurpose } from './batch-answers.js';
import { type Declaration, type DeclaredFile, type Refusal, declare, mediaKeyOf, refused } from './declared.js';
import { type DeclaredInput, extensionOf, shapeRefusal } from './declared.js';
import { declareOriginal, declareWhole } from './originals.js';
import { wayOutOf } from './way-out.js';

export type { UploadPurpose };
export { wayOutOf };

/** What a site and its installation say of the files the site takes. */
export interface FileRules {
  /** The site's `files` setting; null: its pages take no data files. */
  settings: DataSettings | null;
  /** The ceilings of the installation; absent: the defaults. */
  ceilings?: FileCeilings | undefined;
}

/** The format of a file that is only downloaded: nobody looks at its bytes. It is not in the registry (kinds.ts). */
const DOWNLOAD_FORMAT = Object.freeze<FileFormat>({
  ext: DOWNLOAD_ONLY_EXTENSION,
  contentType: 'application/octet-stream',
  validate: 'none',
  check: () => ({ ok: true }),
});

const DOWNLOAD_KIND: DeclaredFile['kind'] = Object.freeze({ id: 'file', keyClass: 'media' });

/** The codes that say something against a file as one of its format, and nothing against it as a download. */
const ABOUT_FORMAT: ReadonlySet<string> = new Set([
  'FILE_FORMAT_UNKNOWN',
  'FILE_KIND_NOT_ALLOWED',
  'CONTENT_DATA_INVALID',
  'CONTENT_DATA_TOO_LARGE',
  'FILE_ORIGINAL_ANIMATED',
]);

/** The refusal of a file for the catalog, with the way out where there is one; any other stays as it is. */
export function withWayOut(file: Pick<DeclaredFile, 'purpose' | 'format'>, refusal: Refusal): Refusal {
  const { ext } = file.format;
  const hasOne = file.purpose === 'catalog' && !isDownloadOnly(ext) && ABOUT_FORMAT.has(refusal.code);
  return hasOne ? { ...refusal, message: `${refusal.message} ${wayOutOf(ext)}` } : refusal;
}

const tooLarge = (what: string, bytes: number, maxBytes: number): Refusal => ({
  code: 'CONTENT_DATA_TOO_LARGE',
  message: `The file is ${sizeText(bytes)}; ${what} is at most ${sizeText(maxBytes)}.`,
});

function declareDownload(sha256: string, bytes: number): Declaration {
  if (bytes > DOWNLOAD_MAX_BYTES) {
    const refusal = tooLarge('a file that is only downloaded', bytes, DOWNLOAD_MAX_BYTES);
    return { ok: false, refusal };
  }
  const key = mediaKeyOf(sha256, DOWNLOAD_FORMAT);
  return { ok: true, file: { sha256, bytes, kind: DOWNLOAD_KIND, format: DOWNLOAD_FORMAT, key, purpose: 'catalog' } };
}

/** The site's limit of a kind; that of the installation also where the site has no `files` setting. */
const limitFor = (kind: FileKind, { settings, ceilings = DEFAULT_FILE_CEILINGS }: FileRules): KindLimit =>
  settings === null ? kindLimitOf(kind, undefined, ceilings) : limitOf(kind, settings);

/** A file over the limit of its kind, with the setting that raises the limit while the installation allows more. */
function overLimit(kind: FileKind, bytes: number, { maxBytes, ceilingBytes }: KindLimit): Refusal {
  const refusal = tooLarge(`${kind.noun} of this site`, bytes, maxBytes);
  if (maxBytes >= ceilingBytes) return refusal;
  const setting = `The setting "files.limits.${kind.id}.maxBytes" raises that, up to ${sizeText(ceilingBytes)}.`;
  return { ...refusal, message: `${refusal.message} ${setting}` };
}

const notAllowed = ({ id, noun }: FileKind): Refusal => ({
  code: 'FILE_KIND_NOT_ALLOWED',
  message: `The media catalog of this site does not take ${noun}: "files.allow" of the site does not name "${id}".`,
});

/** Whether the catalog of a site takes the kind; most kinds it takes on every site. */
const isTaken = (kind: FileKind, extension: string, { settings }: FileRules): boolean =>
  kind.isAskedOfCatalog === undefined || kindFor(extension, settings) !== null;

/** A file of a format of the registry that is no picture. */
function declareData(rules: FileRules, sha256: string, bytes: number, extension: string): Declaration {
  const kind = kindForAny(extension);
  const format = kind && formatOf(kind, extension);
  if (!kind || !format) {
    const unknown = `${extension} is no format the media catalog knows. ${wayOutOf(extension)}`;
    return refused('FILE_FORMAT_UNKNOWN', unknown);
  }
  const file: DeclaredFile = { sha256, bytes, kind, format, key: mediaKeyOf(sha256, format), purpose: 'catalog' };
  if (!isTaken(kind, extension, rules)) return { ok: false, refusal: withWayOut(file, notAllowed(kind)) };
  const limit = limitFor(kind, rules);
  if (bytes <= limit.maxBytes) return { ok: true, file };
  return { ok: false, refusal: withWayOut(file, overLimit(kind, bytes, limit)) };
}

function declarePicture(rules: FileRules, input: DeclaredInput, extension: string): Declaration {
  const declared = declareOriginal(rules.settings, input);
  if (declared.ok) return { ok: true, file: { ...declared.file, purpose: 'catalog' } };
  const format = { ext: extension } as FileFormat;
  return { ok: false, refusal: withWayOut({ purpose: 'catalog', format }, declared.refusal) };
}

/** A file declared for the catalog: where it is stored and how its bytes are checked, or why it is refused. */
export function declareForCatalog(rules: FileRules, input: DeclaredInput): Declaration {
  const extension = extensionOf(input.ext);
  const shape = shapeRefusal(input.sha256, input.bytes, extension);
  if (shape) return shape;
  const [sha256, bytes, ext] = [input.sha256 as string, input.bytes as number, extension as string];
  if (isDownloadOnly(ext)) return declareDownload(sha256, bytes);
  if (originalKindFor(ext) !== null) return declarePicture(rules, input, ext);
  return declareData(rules, sha256, bytes, ext);
}

/** The one way a declared file is judged, at every step of an upload: by what it is uploaded for. */
export const declareFor = (purpose: UploadPurpose, rules: FileRules, input: DeclaredInput): Declaration =>
  purpose === 'catalog' ? declareForCatalog(rules, input) : declare(rules.settings, input);

/** The same of a file sent whole, which an original of a picture is also outside of the catalog's uploads. */
export const declareWholeFor = (purpose: UploadPurpose, rules: FileRules, input: DeclaredInput): Declaration =>
  purpose === 'catalog' ? declareForCatalog(rules, input) : declareWhole(rules.settings, input);
