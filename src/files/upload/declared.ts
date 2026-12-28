// What a client declares of a file it wants stored (file-layer §6.1): its SHA-256, size and extension, checked
// against the site's file settings before any byte is sent. Refusals here are the ones of §6.1 that exist in 4c:
// the site takes no data files, the extension is no kind the site takes, or the file is over its kind's limit.
// (`maxSiteBytes` arrives with slice 10a-1 and takedowns with 10b.) The type comes from the registry, never from
// the client. `declare` takes data files of sources only, of the `media` key class: an image original (originals.ts) is
// declared apart and refused here, and so is every file for the media catalog (catalog-files.ts).
import { type DataSettings, type FileFormat, type FileKind, formatOf, kindFor, originalKindFor } from '../kinds.js';
import { storedKeyOf } from '../key-class.js';
import { limitOf, sizeText } from '../size-limits.js';

/** A file the site may take: where it is stored and how its bytes are checked. */
export interface DeclaredFile {
  sha256: string;
  bytes: number;
  kind: Pick<FileKind, 'keyClass'> & { readonly id: string };
  format: FileFormat;
  /** The stored key: `media/<sha256>.<ext>`, or `private/…` for an original, with the format's own extension. */
  key: string;
  /** Declared for the media catalog, whose uploads are apart from those of sources; absent: a file of a source. */
  purpose?: 'catalog';
}

/** A file as a client declares it, before anybody looked at it. */
export interface DeclaredInput {
  sha256: unknown;
  bytes: unknown;
  ext: unknown;
}

/** Why a declared file is refused before any byte: a stable code and a plain message. */
export interface Refusal {
  code: string;
  message: string;
}

export type Declaration = { ok: true; file: DeclaredFile } | { ok: false; refusal: Refusal };

const SHA256_HEX = /^[0-9a-f]{64}$/;
const EXTENSION = /^\.?[a-z0-9]{1,16}$/;

export const refused = (code: string, message: string): Declaration => ({ ok: false, refusal: { code, message } });

/** The shared media key of a stored file. */
export const mediaKeyOf = (sha256: string, format: FileFormat): string => storedKeyOf('media', sha256, format.ext);

/** The extension as a client may write it (`mp3`, `.MP3`), lowercase with the dot; null when it is no extension. */
export function extensionOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const lower = value.toLowerCase();
  if (!EXTENSION.test(lower)) return null;
  return lower.startsWith('.') ? lower : `.${lower}`;
}

/** Why a declaration is malformed: its SHA-256, size or extension; null when its shape is right. */
export function shapeRefusal(sha256: unknown, bytes: unknown, extension: string | null): Declaration | null {
  if (typeof sha256 !== 'string' || !SHA256_HEX.test(sha256)) {
    return refused('FILE_DECLARATION_INVALID', 'sha256 must be 64 lowercase hex digits.');
  }
  if (!Number.isSafeInteger(bytes) || (bytes as number) < 1) {
    return refused('FILE_DECLARATION_INVALID', 'bytes must be a whole number of bytes, at least 1.');
  }
  if (extension === null) return refused('FILE_DECLARATION_INVALID', 'ext must be a file extension such as "mp3".');
  return null;
}

/** The kind and format of the declared extension on this site, or why the site does not take it. */
function kindRefusal(settings: DataSettings | null, extension: string): Declaration | { kind: FileKind } {
  if (originalKindFor(extension) !== null) {
    const message = `A ${extension} file is an original: send it whole with PUT, never through a batch or session.`;
    return refused('FILE_ORIGINAL_WHOLE_ONLY', message);
  }
  if (settings === null) {
    return refused('FILES_NOT_ENABLED', 'This site takes no data files; its "files" setting is not set.');
  }
  const kind = kindFor(extension, settings);
  if (kind === null) return refused('FILE_KIND_NOT_ALLOWED', `This site does not take ${extension} files.`);
  return { kind };
}

/** A declared file checked against the site's settings: the file to store, or why not. */
export function declare(settings: DataSettings | null, input: DeclaredInput) {
  const extension = extensionOf(input.ext);
  const shape = shapeRefusal(input.sha256, input.bytes, extension);
  if (shape) return shape;
  const found = kindRefusal(settings, extension as string);
  if ('ok' in found) return found;
  const { kind } = found;
  const format = formatOf(kind, extension as string) as FileFormat; // kindFor found the extension in the kind
  const bytes = input.bytes as number;
  const limit = limitOf(kind, settings as DataSettings);
  if (bytes > limit.maxBytes) {
    const message = `The file is ${sizeText(bytes)}; this site's ${kind.id} limit is ${sizeText(limit.maxBytes)}.`;
    return refused('CONTENT_DATA_TOO_LARGE', message);
  }
  const sha256 = input.sha256 as string;
  const file: DeclaredFile = { sha256, bytes, kind, format, key: mediaKeyOf(sha256, format) };
  return { ok: true, file } as Declaration;
}
