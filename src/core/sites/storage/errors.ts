// The fixed texts of the refusals of a site's storage summary, checks and move. They name no bucket,
// endpoint, folder or key value. The contract tool finds each code by its `code: …, category: …` pair.
import { CoreFailure, type CoreError } from '../../errors.js';

type Entry = Pick<CoreError, 'code' | 'category' | 'message'> & { retryable?: boolean };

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
    code: 'STORAGE_TARGET_USED',
    category: 'conflict',
    message:
      'A media catalog was kept in this storage before, and it cannot be used again, also not to move back. ' +
      'Choose a new, empty bucket.',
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
  {
    code: 'STORAGE_TARGET_CHECK_FAILED',
    category: 'refused',
    message: 'The new storage did not pass its check; check it again to see which step fails. Nothing was changed.',
  },
  {
    code: 'STORAGE_MOVE_JOURNAL_DAMAGED',
    category: 'conflict',
    message:
      'The media catalog cannot be read as a whole, here or in the new storage. Nothing was switched. ' +
      'Cancel this move.',
  },
  {
    code: 'STORAGE_MOVE_JOURNAL_FULL',
    category: 'refused',
    message: 'The media catalog takes no more changes, so its storage cannot move. Cancel this move.',
  },
  {
    code: 'STORAGE_MOVE_JOURNAL_NOT_READY',
    category: 'conflict',
    message:
      'A storage did not give the media catalog in the time a server waits for it. Resume the move, or cancel it.',
    retryable: true,
  },
  {
    code: 'STORAGE_MOVE_CONFIRMATION_MISMATCH',
    category: 'invalid',
    message: "The confirmation is not this site's id; nothing was changed. Type the site id exactly to move.",
  },
  {
    code: 'STORAGE_CHANGED',
    category: 'conflict',
    message: "The site's storage changed since the plan was made; make the plan again. Nothing was changed.",
  },
  {
    code: 'STORAGE_MOVING',
    category: 'busy',
    message: "A move of this site's storage is not finished; resume it or wait for it. Nothing was changed.",
  },
  {
    code: 'STORAGE_PREVIOUS_KEPT',
    category: 'refused',
    message:
      "The old copy from this site's last storage move is kept. Remove the old copy, or move back to it, " +
      'before moving the site again. Nothing was changed.',
  },
  {
    code: 'STORAGE_MOVE_IN_PROGRESS',
    category: 'busy',
    message:
      'Publishing of this site waits while its storage moves. Try again when the move has ended or stopped ' +
      '(Settings › Storage, or `operation list`). Nothing was changed.',
  },
  {
    code: 'STORAGE_MOVE_BUSY',
    category: 'busy',
    message:
      'Other work of the site did not end in time, an operation awaits recovery (`operation recover`), or the ' +
      'last deletes of a stopped cancel or removal may still reach that storage. Nothing was changed: try ' +
      'again in a minute (a stopped move: resume it).',
  },
  {
    code: 'STORAGE_MOVE_UNKNOWN',
    category: 'not_found',
    message: 'This site has no such storage move.',
  },
  {
    code: 'STORAGE_MOVE_NOT_RESUMABLE',
    category: 'refused',
    message: 'This storage move is running or has ended; only a stopped or failed move is resumed.',
  },
  {
    code: 'STORAGE_MOVE_NOT_STOPPABLE',
    category: 'refused',
    message: 'This storage move is not running, or it is switching the site over and is no longer stopped.',
  },
  {
    code: 'STORAGE_MOVE_INTERRUPTED',
    category: 'internal',
    message: 'The storage move stopped unexpectedly (its process is gone). Resume it: it goes on where it was.',
    retryable: true,
  },
  {
    code: 'STORAGE_MOVE_OBJECT_TOO_LARGE',
    category: 'refused',
    message:
      'A file of the site is larger than a storage move copies (256 MiB). Nothing was switched: the site stays on ' +
      'its present storage. Cancel this move; such a site can move once a storage move streams large files.',
  },
  {
    code: 'STORAGE_MOVE_VERIFY_FAILED',
    category: 'conflict',
    message: 'A file read back from the new storage differs from the one copied. Resume to copy it again.',
    retryable: true,
  },
  {
    code: 'STORAGE_MOVE_TARGET_CONFLICT',
    category: 'conflict',
    message: 'The new storage holds its own, different version of a file; the move never replaces it.',
  },
  {
    code: 'STORAGE_MOVE_SOURCE_MISSING',
    category: 'conflict',
    message: 'A file disappeared from the current storage during the move; nothing was switched.',
  },
  {
    code: 'STORAGE_MOVE_INCOMPLETE',
    category: 'conflict',
    message: 'Not every file was copied and checked before the switch; nothing was switched. Resume the move.',
    retryable: true,
  },
  {
    code: 'STORAGE_MOVE_CLAIM_LOST',
    category: 'conflict',
    message: 'The move lost its operation to recovery (its process stalled); this run stopped. Resume the move.',
    retryable: true,
  },
  {
    code: 'STORAGE_MOVE_NOT_CANCELLABLE',
    category: 'refused',
    message:
      'This storage move cannot be cancelled now: it runs, or it switched the site over already (move back ' +
      'instead). Stop it first; only a stopped or failed move is cancelled. Nothing was changed.',
  },
  {
    code: 'STORAGE_CANCEL_INTERRUPTED',
    category: 'internal',
    message: 'Cancelling the storage move stopped unexpectedly (its process is gone). Cancel it again: it goes on.',
    retryable: true,
  },
  {
    code: 'STORAGE_NO_PREVIOUS',
    category: 'not_found',
    message: 'This site keeps no old copy from a storage move (or it is being removed). Nothing was changed.',
  },
  {
    code: 'STORAGE_PREVIOUS_FOREIGN',
    category: 'conflict',
    message:
      "The old copy's storage does not hold only this site's old copy any more (the site or another site " +
      'uses it, or it names another site). Nothing was deleted.',
  },
  {
    code: 'STORAGE_REMOVE_CONFIRMATION_MISMATCH',
    category: 'invalid',
    message: "The confirmation is not this site's id; nothing was deleted. Type the site id exactly to remove.",
  },
  {
    code: 'STORAGE_REMOVE_INTERRUPTED',
    category: 'internal',
    message: 'Removing the old copy stopped unexpectedly (its process is gone). Remove it again: it goes on.',
    retryable: true,
  },
] as const satisfies readonly Entry[];

export type StorageErrorCode = (typeof ERRORS)[number]['code'];

/** The refusal of this code, with its fixed text; `fields` say which input is wrong. */
export function storageRefusal(code: StorageErrorCode, fields?: CoreError['fields']): CoreFailure {
  const entry = ERRORS.find((candidate) => candidate.code === code) as Entry;
  const retryable = entry.retryable ?? entry.category === 'busy';
  return new CoreFailure({ ...entry, retryable, ...(fields ? { fields } : {}) });
}

/** The plain error of a code, for an answer that reports a refusal instead of raising it. */
export function storageError(code: StorageErrorCode): CoreError {
  return storageRefusal(code).coreError;
}

/** Whether `code` is one of this table's codes. */
export function isStorageErrorCode(code: string): code is StorageErrorCode {
  return ERRORS.some((candidate) => candidate.code === code);
}
