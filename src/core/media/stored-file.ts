// The checks a file passes before a version may name it (docs/contracts/media-catalog.md §8, files-api.md
// "Originals"), in this order: the site's store holds the object, which is what possession means while every site has a
// store of its own; it has the declared size; a receipt says its bytes passed the current check of its format (an
// object without one, moved from other storage say, is checked now); and the site takes its size.
import type { VersionFacts } from '../../catalog/index.js';
import { originalKindFor } from '../../files/kinds.js';
import { declareOriginal } from '../../files/upload/originals.js';
import { storedState } from '../../files/upload/stored.js';
import { CoreFailure, refusal } from '../errors.js';
import type { Media } from './access.js';
import type { StoredFile } from './schemas.js';

const NOT_AN_IMAGE = 'The catalog takes still images only (jpg, png, webp, gif, avif) for now.';
const NOT_STORED = 'The storage of this site does not hold this file; upload it first, then send the request again.';

const refused = (code: string, message: string) =>
  new CoreFailure({ code, category: 'refused', retryable: false, message });

/** The version `file` makes, without a look at the store: the format's own extension, the class of its kind. */
export function versionOfFile({ config }: Media, file: StoredFile): VersionFacts {
  if (originalKindFor(`.${file.ext}`) === null) throw refusal('MEDIA_KIND_UNSUPPORTED', 'refused', NOT_AN_IMAGE);
  const declared = declareOriginal(config.data ?? null, file);
  if (!declared.ok) throw refused(declared.refusal.code, declared.refusal.message);
  const { sha256, bytes, format, kind } = declared.file;
  return { sha256, ext: format.ext.slice(1), bytes, class: kind.keyClass };
}

/** Refuses a file the site's store does not hold, or whose bytes did not pass their check. */
export async function requireStored({ config, store }: Media, file: StoredFile): Promise<void> {
  const declared = declareOriginal(config.data ?? null, file);
  if (!declared.ok) throw refused(declared.refusal.code, declared.refusal.message);
  const found = await storedState(store, declared.file, false);
  if (found.status === 'refused') throw refused(found.refusal.code, found.refusal.message);
  if (found.status !== 'present') throw refusal('MEDIA_FILE_NOT_STORED', 'not_found', NOT_STORED);
}
