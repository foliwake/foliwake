// A file as a version names it, and the checks it passes before a new request may (docs/contracts/media-catalog.md §8,
// files-api.md "Files of the media catalog"), in this order: the site takes a file of its format and size; the site's
// store holds the object, which is what possession means while every site has a store of its own; it has the declared
// size; a receipt says its bytes passed the current check of its format (an object without one is checked now, and
// every object with FOLIWAKE_VERIFY_EXISTING=1; one that takes minutes to read is refused until its check has ended).
// The checks run inside the catalog's write, under the site's lease: what empties or replaces the storage holds the
// same lease, so the bytes are still there when the version is committed.
import { DOWNLOAD_ONLY_EXTENSION } from '@foliwake/release-formats/download-only';

import { CATALOG_KINDS, type VersionFacts, kindOfExt } from '../../catalog/index.js';
import { checkedFormatOf } from '../../files/kinds.js';
import { declareForCatalog, wayOutOf } from '../../files/upload/catalog-files.js';
import type { Declaration, DeclaredFile } from '../../files/upload/declared.js';
import { storedState } from '../../files/upload/stored.js';
import { verifyExistingOf } from '../../publish/upload-session.js';
import { fileRulesOf } from '../../sites/file-settings.js';
import { CoreFailure, refusal } from '../errors.js';
import type { Media } from './access.js';
import type { StoredFile } from './schemas.js';

/** `fwdl`: the extension of a file that is only downloaded, as the catalog writes it. */
const DOWNLOAD_EXT = DOWNLOAD_ONLY_EXTENSION.slice(1);

const NOT_STORED = 'The storage of this site does not hold this file; upload it first, then send the request again.';
const NOT_VERIFIED =
  'The storage of this site holds this file, but its check has not ended. Ask the batch check of the uploads for it ' +
  'until it is present, then send the request again.';
const NEEDS_ORIGINAL =
  'A file that is only downloaded (ext "fwdl") says with `original` which extension it had, such as "pdf", or "bin" ' +
  'for none.';
const NO_ORIGINAL = 'Only a file that is only downloaded (ext "fwdl") has an `original`; leave it out.';

const refused = (code: string, message: string) =>
  new CoreFailure({ code, category: 'refused', retryable: false, message });

/** The extension a version of this file has: the format's own, also for an alias of it (`jpeg`). */
const canonicalExt = (ext: string): string =>
  ext === DOWNLOAD_EXT ? ext : (checkedFormatOf(`.${ext}`)?.ext.slice(1) ?? ext);

/** Whether the file says its original extension exactly when a version of it has one. */
function requireOriginalFor(isDownload: boolean, original: string | undefined): void {
  if (isDownload === (original !== undefined)) return;
  throw refusal('MEDIA_FILE_INVALID', 'invalid', isDownload ? NEEDS_ORIGINAL : NO_ORIGINAL);
}

/**
 * The version `file` makes: the format's own extension, the class of its kind. A function of the file alone, so that a
 * retry makes the same one whatever the site's settings became.
 */
export function versionOfFile({ sha256, bytes, ext: declared, original }: StoredFile): VersionFacts {
  const ext = canonicalExt(declared);
  const kind = CATALOG_KINDS.get(kindOfExt(ext) ?? '');
  if (kind === undefined) {
    const text = `"${declared}" is no format the media catalog knows. ${wayOutOf(`.${declared}`)}`;
    throw refusal('MEDIA_KIND_UNSUPPORTED', 'refused', text);
  }
  requireOriginalFor(kind.opaque === true, original);
  return { sha256, ext, bytes, class: kind.class, ...(original === undefined ? {} : { original }) };
}

/** The file of a declaration the site takes; refuses any other. */
function requireTaken(declared: Declaration): DeclaredFile {
  if (!declared.ok) throw refused(declared.refusal.code, declared.refusal.message);
  return declared.file;
}

/** The file as the site takes it, by its format and size alone; refuses any other. */
export const requireDeclared = ({ config }: Pick<Media, 'config'>, file: StoredFile): DeclaredFile =>
  requireTaken(declareForCatalog(fileRulesOf(config), file));

/** Refuses a file the site does not take, its store does not hold, or whose bytes did not pass their check. */
export async function requireStored(media: Media, file: StoredFile): Promise<void> {
  const found = await storedState(media.store, requireDeclared(media, file), verifyExistingOf(undefined));
  if (found.status === 'refused') throw refused(found.refusal.code, found.refusal.message);
  if (found.status === 'unverified') throw refusal('MEDIA_FILE_NOT_VERIFIED', 'conflict', NOT_VERIFIED);
  if (found.status === 'missing') throw refusal('MEDIA_FILE_NOT_STORED', 'not_found', NOT_STORED);
}
