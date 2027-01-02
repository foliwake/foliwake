// Originals: the bytes of a kind of the `private` key class (src/files/key-class.ts), today an image a catalog item
// will name. It is stored create-only at `private/<sha256>.<ext>`; its check decodes it whole
// (src/files/image-decode.ts) before a byte is stored. Among the files of sources it is uploaded whole, in one PUT of
// at most its kind's limit, and their batch check and upload sessions never name one (declared.ts); the uploads for the
// catalog take it as any other file (catalog-files.ts). No download by hash names one (files-download.ts).
//
// An original needs no `files` setting: it is no data file, and nothing of it is delivered. Its limit is the site's
// `files.limits.<kind>` when the site sets one, else the kind's default, and never more than ORIGINAL_MAX_BYTES.
import { type DataSettings, type FileFormat, type FileKind, formatOf, originalKindFor } from '../kinds.js';
import { storedKeyOf } from '../key-class.js';
import { WHOLE_VALIDATION_MAX } from '../limits.js';
import { limitOf, sizeText } from '../size-limits.js';
import {
  type Declaration,
  type DeclaredFile,
  type DeclaredInput,
  declare,
  extensionOf,
  refused,
  shapeRefusal,
} from './declared.js';

/** Whether a declared file is an original: of the private key class, sent whole. */
export const isOriginal = (file: Pick<DeclaredFile, 'kind'>): boolean => file.kind.keyClass === 'private';

/** The stored key of an original: `private/<sha256>.<ext>`, with the format's own extension. */
export const privateKeyOf = (sha256: string, format: FileFormat): string => storedKeyOf('private', sha256, format.ext);

/**
 * The largest original: its check holds it whole to decode it, so it is bounded as every kind checked whole is. An
 * installation's image ceiling may be higher for the image pipeline; an original is held to this one as well.
 */
export const ORIGINAL_MAX_BYTES = WHOLE_VALIDATION_MAX;

interface Original {
  kind: FileKind;
  format: FileFormat;
  bytes: number;
}

function overLimit({ kind, format, bytes }: Original, settings: DataSettings | null): Declaration | null {
  const siteMaxBytes = Math.min(limitOf(kind, settings ?? {}).maxBytes, ORIGINAL_MAX_BYTES);
  const maxBytes = Math.min(siteMaxBytes, format.maxBytes ?? siteMaxBytes);
  if (bytes <= maxBytes) return null;
  const what = maxBytes < siteMaxBytes ? `a ${format.ext} picture` : 'an original of this site';
  const message = `The file is ${sizeText(bytes)}; ${what} is at most ${sizeText(maxBytes)}.`;
  return refused('CONTENT_DATA_TOO_LARGE', message);
}

/** An original declared for a whole PUT: where it is stored, or why it is refused before any byte. */
export function declareOriginal(settings: DataSettings | null, input: DeclaredInput): Declaration {
  const extension = extensionOf(input.ext);
  const shape = shapeRefusal(input.sha256, input.bytes, extension);
  if (shape) return shape;
  const kind = originalKindFor(extension as string);
  if (kind === null) return refused('FILE_KIND_NOT_ALLOWED', `A ${extension} file is no original.`);
  const bytes = input.bytes as number;
  const sha256 = input.sha256 as string;
  const format = formatOf(kind, extension as string) as FileFormat; // originalKindFor found it in the kind
  const tooLarge = overLimit({ kind, format, bytes }, settings);
  if (tooLarge) return tooLarge;
  return { ok: true, file: { sha256, bytes, kind, format, key: privateKeyOf(sha256, format) } };
}

/** A file declared for a whole PUT: an original by its extension, else a data file of the site. */
export function declareWhole(settings: DataSettings | null, input: DeclaredInput) {
  const extension = extensionOf(input.ext);
  const isOriginalExtension = extension !== null && originalKindFor(extension) !== null;
  return isOriginalExtension ? declareOriginal(settings, input) : declare(settings, input);
}
