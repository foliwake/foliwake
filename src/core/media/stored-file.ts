// A file as a version names it, and the checks it passes before a new request may (docs/contracts/media-catalog.md §8,
// files-api.md "Originals"), in this order: the site takes its size; the site's store holds the object, which is what
// possession means while every site has a store of its own; it has the declared size; a receipt says its bytes passed
// the current check of its format (an object without one is checked now, and every object with
// FOLIWAKE_VERIFY_EXISTING=1). The checks run inside the catalog's write, under the site's lease: what empties or
// replaces the storage holds the same lease, so the bytes are still there when the version is committed.
import type { VersionFacts } from '../../catalog/index.js';
import { formatOf, originalKindFor } from '../../files/kinds.js';
import type { Declaration, DeclaredFile } from '../../files/upload/declared.js';
import { declareOriginal } from '../../files/upload/originals.js';
import { storedState } from '../../files/upload/stored.js';
import { verifyExistingOf } from '../../publish/upload-session.js';
import { CoreFailure, refusal } from '../errors.js';
import type { Media } from './access.js';
import type { StoredFile } from './schemas.js';

const NOT_AN_IMAGE = 'The catalog takes still images only (jpg, png, webp, gif, avif) for now.';
const NOT_STORED = 'The storage of this site does not hold this file; upload it first, then send the request again.';

const refused = (code: string, message: string) =>
  new CoreFailure({ code, category: 'refused', retryable: false, message });

/**
 * The version `file` makes: the format's own extension, the class of its kind. A function of the file alone, so that a
 * retry makes the same one whatever the site's settings became.
 */
export function versionOfFile({ sha256, bytes, ext }: StoredFile): VersionFacts {
  const kind = originalKindFor(`.${ext}`);
  const format = kind && formatOf(kind, `.${ext}`);
  if (!kind || !format) throw refusal('MEDIA_KIND_UNSUPPORTED', 'refused', NOT_AN_IMAGE);
  return { sha256, ext: format.ext.slice(1), bytes, class: kind.keyClass };
}

/** The file of a declaration the site takes; refuses any other. */
export function requireTaken(declared: Declaration): DeclaredFile {
  if (!declared.ok) throw refused(declared.refusal.code, declared.refusal.message);
  return declared.file;
}

/** Refuses a file the site does not take, its store does not hold, or whose bytes did not pass their check. */
export async function requireStored({ config, store }: Media, file: StoredFile): Promise<void> {
  const declared = requireTaken(declareOriginal(config.data ?? null, file));
  const found = await storedState(store, declared, verifyExistingOf(undefined));
  if (found.status === 'refused') throw refused(found.refusal.code, found.refusal.message);
  if (found.status !== 'present') throw refusal('MEDIA_FILE_NOT_STORED', 'not_found', NOT_STORED);
}
