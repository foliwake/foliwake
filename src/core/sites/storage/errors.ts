// The fixed texts of the refusals of a site's storage summary, checks and move. They name no bucket,
// endpoint, folder or key value. The contract tool finds each code by its `code: …, category: …` pair.
import { CoreFailure, type CoreError } from '../../errors.js';

type Entry = Pick<CoreError, 'code' | 'category' | 'message'>;

const ERRORS = [
  {
    code: 'STORAGE_MOVE_UNAVAILABLE',
    category: 'refused',
    message: "This server cannot move a site's storage.",
  },
  {
    code: 'SITES_IN_FILE',
    category: 'refused',
    message:
      'The sites of this server are listed in its configuration file, so running services would not follow ' +
      "a move. Keep the sites in the site database to move a site's storage.",
  },
  {
    code: 'STORAGE_TARGET_INVALID',
    category: 'invalid',
    message: 'The new storage is not valid; the fields say what is wrong. Nothing was changed.',
  },
  {
    code: 'STORAGE_TARGET_SAME',
    category: 'refused',
    message: 'The site already uses this storage. Choose other storage.',
  },
  {
    code: 'STORAGE_TARGET_IN_USE',
    category: 'conflict',
    message: 'Another site of this server uses this storage. Every site needs its own bucket.',
  },
  {
    code: 'STORAGE_LOCAL_UNAVAILABLE',
    category: 'refused',
    message: 'This server has no storage on its own disk for sites (its provisioning template names none).',
  },
  {
    code: 'STORAGE_KEYS_MISSING',
    category: 'refused',
    message: 'A key variable named for this storage is not set on this server.',
  },
  {
    code: 'STORAGE_TARGET_NOT_EMPTY',
    category: 'conflict',
    message: 'The new storage already holds files. Choose an empty bucket.',
  },
  {
    code: 'STORAGE_TARGET_FOREIGN',
    category: 'conflict',
    message: 'The new storage holds another Foliwake site.',
  },
  {
    code: 'STORAGE_TARGET_NO_SPACE',
    category: 'refused',
    message: 'There is not enough free disk space for the site.',
  },
] as const satisfies readonly Entry[];

export type StorageErrorCode = (typeof ERRORS)[number]['code'];

/** The refusal of this code, with its fixed text; `fields` say which input is wrong. */
export function storageRefusal(code: StorageErrorCode, fields?: CoreError['fields']): CoreFailure {
  const entry = ERRORS.find((candidate) => candidate.code === code) as Entry;
  const retryable = entry.category === 'busy';
  return new CoreFailure({ ...entry, retryable, ...(fields ? { fields } : {}) });
}

/** The plain error of a code, for an answer that reports a refusal instead of raising it. */
export function storageError(code: StorageErrorCode): CoreError {
  return storageRefusal(code).coreError;
}
