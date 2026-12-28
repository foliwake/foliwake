// The catalog's errors as core answers them: fixed texts, since the journal's own details can name store keys.
import { CatalogError, type CatalogErrorCode, type VoidReason, voidCodeOf } from '../../catalog/index.js';
import { type CoreError, CoreFailure } from '../errors.js';

type Text = Pick<CoreError, 'category' | 'retryable' | 'message'>;

const RESTART = 'the operator inspects the server log and restarts the server.';

const DIFFERENT_KIND = 'The file is of another kind than the item. Make a new item of it.';

const CATALOG_ERRORS: Record<CatalogErrorCode, Text> = {
  CATALOG_OPTIONS_INVALID: { category: 'internal', retryable: false, message: 'The catalog was opened wrongly.' },
  CATALOG_SCOPE_INVALID: { category: 'internal', retryable: false, message: 'The catalog was opened wrongly.' },
  CATALOG_REQUEST_INVALID: { category: 'invalid', retryable: false, message: 'The change is not a valid one.' },
  CATALOG_REQUEST_EXPIRED: {
    category: 'invalid',
    retryable: false,
    message: 'The request id is more than 24 hours old; make a new request.',
  },
  CATALOG_REQUEST_AHEAD: {
    category: 'invalid',
    retryable: false,
    message: "The request id is ahead of the server's clock; check the clock of this computer.",
  },
  CATALOG_REQUEST_TOO_LARGE: { category: 'invalid', retryable: false, message: 'The change is too large.' },
  CATALOG_TOO_MANY_CHANGES: { category: 'invalid', retryable: false, message: 'The request has too many changes.' },
  CATALOG_REQUEST_REUSED: {
    category: 'conflict',
    retryable: false,
    message: 'This request id was used for another change; make a new request.',
  },
  CATALOG_UNKNOWN_ITEM: { category: 'not_found', retryable: false, message: 'The catalog has no such item.' },
  CATALOG_ITEM_CHANGED: {
    category: 'conflict',
    retryable: false,
    message: 'The item changed since it was read. Read it again and repeat the change.',
  },
  CATALOG_ITEM_TRASHED: {
    category: 'conflict',
    retryable: false,
    message: 'The item is in the trash. Restore it first, then repeat the change.',
  },
  CATALOG_ITEM_EXISTS: { category: 'conflict', retryable: false, message: 'An item with this id exists.' },
  CATALOG_NAME_TAKEN: { category: 'conflict', retryable: false, message: 'Another item has this path.' },
  CATALOG_NAME_IS_ALIAS: {
    category: 'conflict',
    retryable: false,
    message: 'The path is a former path of another item, which it still names.',
  },
  CATALOG_SAME_PATH: { category: 'conflict', retryable: false, message: 'The item is at this path already.' },
  CATALOG_KIND_DIFFERS: { category: 'conflict', retryable: false, message: DIFFERENT_KIND },
  CATALOG_SAME_STATE: {
    category: 'conflict',
    retryable: false,
    message: 'The item is in the trash already, or is not in the trash.',
  },
  CATALOG_JOURNAL_FULL: { category: 'refused', retryable: false, message: 'The catalog takes no more changes.' },
  CATALOG_INTEGRITY: {
    category: 'internal',
    retryable: false,
    message: `The catalog of this site holds a damaged record and is not used: ${RESTART}`,
  },
  CATALOG_ROOT_UNSUPPORTED: {
    category: 'unavailable',
    retryable: false,
    message: 'The catalog of this site was written by another version of the engine.',
  },
  CATALOG_ROOT_CHANGED: {
    category: 'unavailable',
    retryable: false,
    message: `The catalog of this site was replaced while the server ran: ${RESTART}`,
  },
  CATALOG_BUSY: { category: 'busy', retryable: true, message: 'The catalog did not finish the change in time.' },
  STORAGE_MOVED: {
    category: 'unavailable',
    retryable: true,
    message: "The site's storage moved; nothing was changed. Send the same request again.",
  },
  STORE_UNAVAILABLE: {
    category: 'unavailable',
    retryable: true,
    message: 'The storage of this site cannot be reached.',
  },
  STORE_UNSUPPORTED: {
    category: 'unavailable',
    retryable: false,
    message: 'The storage of this site does not support safe publication.',
  },
};

const MAYBE = 'It is not known whether the change was saved: send the same request again, with the same request id.';

/** The change of a request is saved, but what it left cannot be read now. */
export const answerUnavailable = (cause: unknown): CoreFailure =>
  new CoreFailure(
    {
      code: 'MEDIA_ANSWER_UNAVAILABLE',
      category: 'unavailable',
      retryable: true,
      message:
        'The change is saved, but its answer cannot be read now. Send the same request again, with the same request ' +
        'id, for the answer: it changes nothing twice.',
    },
    cause,
  );

/** The change of a request is saved, but the caller may not see the item as it left it. */
export const answerForbidden = (cause: unknown): CoreFailure =>
  new CoreFailure(
    {
      code: 'ROLE_FORBIDS',
      category: 'forbidden',
      retryable: false,
      message: 'The change is saved, but the role of this grant does not allow it to see the item.',
    },
    cause,
  );

/** A catalog error for a client; one whose outcome is unknown says so, and how to find out. */
export function catalogFailure(error: CatalogError): CoreFailure {
  const { message, ...text } = CATALOG_ERRORS[error.code];
  const isUnknown = error.details.submitted === 'maybe';
  return new CoreFailure({ code: error.code, ...text, message: isUnknown ? `${message} ${MAYBE}` : message }, error);
}

/** The answer to a request the journal recorded without effect: that of the refusal it would have been. */
export const voidRefusal = (reason: VoidReason): CoreFailure =>
  catalogFailure(new CatalogError(voidCodeOf(reason), reason));
