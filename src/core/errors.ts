// The one error shape of core. `CoreError` is plain data, safe to send to any
// client; `CoreFailure` is the tRPC error that carries it. A failure's `cause`
// keeps the engine's own error, inside this process only (`--debug`).
import { TRPCError } from '@trpc/server';
import { ZodError } from 'zod';

import { CatalogError } from '../catalog/index.js';
import { isBusyError } from '../operations/busy.js';
import { MoveError } from '../operations/storage-move/records.js';
import { PublishingHeldError } from '../operations/storage-move/publishing-hold.js';
import { StorageResetError, type StorageResetErrorCode } from '../operations/storage-reset.js';
import { PublishError } from '../publish/errors.js';
import { StateLockedError } from '../shared/state-lock.js';
import { SiteBindingError, type SiteBindingErrorCode } from '../sites/binding.js';
import { ConfigError } from '../sites/config.js';
import { ConfigSelectionError } from '../sites/config-required.js';
import { SiteHasNoStorageError } from '../sites/local-project.js';
import { ProvisioningError, type ProvisioningErrorCode } from '../sites/provisioning.js';
import { RepositoryError, type RepositoryErrorCode } from '../sites/repository.js';
import { SourceError } from '../sources/config.js';
import { StoreError, type StoreErrorKind } from '../store/errors.js';
import { engineError } from './operations/engine-errors.js';
import { catalogFailure } from './media/errors.js';
import { isStorageErrorCode, storageRefusal } from './sites/storage/errors.js';

const TRPC_CODE_BY_CATEGORY = {
  invalid: 'BAD_REQUEST',
  refused: 'UNPROCESSABLE_CONTENT',
  not_found: 'NOT_FOUND',
  unauthorized: 'UNAUTHORIZED',
  forbidden: 'FORBIDDEN',
  conflict: 'CONFLICT',
  busy: 'TOO_MANY_REQUESTS',
  unavailable: 'SERVICE_UNAVAILABLE',
  internal: 'INTERNAL_SERVER_ERROR',
} as const;

/** Every category a `CoreError` can have, in order (the contract of core lists them). */
export const CORE_ERROR_CATEGORIES = Object.freeze(
  Object.keys(TRPC_CODE_BY_CATEGORY),
) as readonly CoreError['category'][];

export interface CoreError {
  code: string;
  /** No absolute paths, bucket names or secrets. */
  message: string;
  category: keyof typeof TRPC_CODE_BY_CATEGORY;
  retryable: boolean;
  fields?: { path: string; message: string }[];
}

export class CoreFailure extends TRPCError {
  declare readonly coreError: CoreError;

  constructor(coreError: CoreError, cause?: unknown) {
    super({ code: TRPC_CODE_BY_CATEGORY[coreError.category], message: coreError.message, cause });
    this.coreError = coreError;
  }
}

/**
 * A refusal of core itself. Fixed texts only: what the caller asked for is not checked yet. A `busy` one may be
 * tried again.
 */
export function refusal(code: string, category: CoreError['category'], message: string): CoreFailure {
  return new CoreFailure({ code, category, message, retryable: category === 'busy' });
}

// Fixed texts: an engine message can name the bucket, the endpoint or a directory.
const STORE_ERRORS: Record<StoreErrorKind, Pick<CoreError, 'code' | 'category' | 'retryable' | 'message'>> = {
  unavailable: {
    code: 'STORE_UNAVAILABLE',
    category: 'unavailable',
    retryable: true,
    message: 'The storage of this site cannot be reached.',
  },
  ambiguous: {
    code: 'STORE_AMBIGUOUS',
    category: 'unavailable',
    retryable: true,
    message: 'The storage of this site did not answer clearly.',
  },
  unsupported: {
    code: 'STORE_UNSUPPORTED',
    category: 'unavailable',
    retryable: false,
    message: 'The storage of this site does not support safe publication.',
  },
  integrity: {
    code: 'STORE_INTEGRITY',
    category: 'internal',
    retryable: false,
    message: 'The storage of this site holds a missing or unexpected record.',
  },
  missing_bucket: {
    code: 'STORE_MISSING',
    category: 'unavailable',
    retryable: false,
    message: 'The storage of this site does not exist yet; initialise the site first.',
  },
};

// Fixed texts: an engine message can quote a source's settings. Its stable code stays in `code`.
const SOURCE_ERROR_TEXTS: Readonly<Record<string, string>> = {
  SOURCE_NOT_SYNCED: 'A content source of this site has no selected snapshot; sync it first.',
  SOURCE_CONTENT_OVERRIDE_REFUSED:
    'A content folder cannot replace the sources of this site: they need the page ledger. Configure the folder ' +
    'as a source instead.',
  SOURCE_UNKNOWN: 'This site has no such content source.',
};

// Fixed texts: the engine's detail names paths, the bucket and the other sites.
const PROVISIONING_ERRORS: Record<ProvisioningErrorCode, Pick<CoreError, 'category' | 'retryable' | 'message'>> = {
  SITES_CREATE_UNAVAILABLE: {
    category: 'refused',
    retryable: false,
    message: 'This server does not create sites (it has no provisioning template).',
  },
  SITE_EXISTS: { category: 'conflict', retryable: false, message: 'A site with this id exists already.' },
  SITE_STATE_EXISTS: {
    category: 'conflict',
    retryable: false,
    message: 'The server already holds state for a site with this id; the operator has to remove it first.',
  },
  SITE_CONFIG_REFUSED: {
    category: 'invalid',
    retryable: false,
    message:
      "The new site does not fit the server's configuration (for example, one of its addresses belongs to " +
      'another site).',
  },
  SITE_CONFIG_CONFLICT: {
    category: 'busy',
    retryable: true,
    message: "The server's configuration changed while the site was being added; try again.",
  },
  STORAGE_BUCKET_MISSING: {
    category: 'refused',
    retryable: false,
    message:
      'The storage for this site does not exist and this server does not create it; the operator creates it first.',
  },
  STORAGE_BUCKET_OCCUPIED: {
    category: 'conflict',
    retryable: false,
    message: 'The storage for this site already holds a Foliwake site.',
  },
  CODE_BUNDLE_REFUSED: {
    category: 'refused',
    retryable: false,
    message:
      'The code sent with this request is refused: a symbolic link points out of its folder, or it holds too ' +
      'many or too large files.',
  },
  SITE_ORG_UNKNOWN: {
    category: 'refused',
    retryable: false,
    message: 'The organisation of this site does not exist on this server.',
  },
  SITE_CREATION_BUSY: {
    category: 'busy',
    retryable: true,
    message: 'An earlier creation of this site has not finished; wait for it, or run operation recovery on the server.',
  },
  CODE_BUNDLE_INVALID: {
    category: 'invalid',
    retryable: false,
    message: 'The code sent with this request is not a Git bundle of the named commit.',
  },
};

// Fixed texts: the engine's detail names the checkout's path and its remote.
const REPOSITORY_ERROR_TEXTS: Record<RepositoryErrorCode, string> = {
  CODE_ROOT_NOT_GIT: "The site's code folder is not a Git checkout.",
  CODE_ROOT_NOT_REPOSITORY_ROOT: "The site's code folder is not the root of its Git checkout.",
  CODE_REPOSITORY_INVALID: "The site's code repository setting is not a repository address.",
  CODE_REPOSITORY_MISMATCH:
    "The site's code checkout does not point at the repository the site is bound to; nothing was uploaded.",
};

// Fixed texts: the engine's detail names the bucket and the state folder.
const SITE_BINDING_TEXTS: Record<SiteBindingErrorCode, string> = {
  SITE_NOT_ADOPTED:
    'The storage and the state of this site are not bound to it yet. A new site is bound by its release 1: ' +
    '`foliwake code prepare` makes it. A site that was published before is attached with `foliwake site adopt` ' +
    'on the server.',
  SITE_BINDING_CONFLICT:
    'The storage of this site is bound to another site or to other storage settings, or its binding record cannot ' +
    'be read. Check the storage settings of the site. Nothing was changed.',
  SITE_STATE_CONFLICT:
    'The state folder of this site is bound to another site or to other storage settings, holds the history of an ' +
    'earlier installation, or its binding record cannot be read. Check the state folder and the storage settings ' +
    'of the site. Nothing was changed.',
  SITE_RESET_UNFINISHED:
    'A reset of the storage of this site stopped before it ended. Run the reset again (`site reset-storage`): it goes ' +
    'on from the step it reached and binds the site again. Nothing was changed.',
};

// Fixed texts: the engine's detail names the bucket, its binding and the state folder.
const STORAGE_RESET_ERRORS: Record<StorageResetErrorCode, Pick<CoreError, 'category' | 'retryable' | 'message'>> = {
  RESET_STORAGE_FOREIGN: {
    category: 'conflict',
    retryable: false,
    message:
      'The storage of this site is bound to another site, or holds a published site that is not bound to it; a ' +
      "reset deletes only storage bound to this very site. Check the site's storage settings; nothing was " +
      'archived or deleted.',
  },
  RESET_STORAGE_CATALOG: {
    category: 'refused',
    retryable: false,
    message:
      'The storage of this site holds a media catalog, or a change of one was begun there, and a reset of such a ' +
      'storage is not supported: a write still on its way could damage the catalog made after the reset. Nothing ' +
      'was archived or deleted. To start over, create a new site with storage of its own.',
  },
  RESET_STORAGE_NOT_EMPTY: {
    category: 'conflict',
    retryable: true,
    message:
      'Objects were written to the storage of this site while the reset emptied it. Stop what writes to it, then ' +
      'run the reset again: it goes on from this step.',
  },
  RESET_STORAGE_MARKER_INVALID: {
    category: 'internal',
    retryable: false,
    message:
      'The progress record of an earlier storage reset of this site cannot be used (unreadable, or written for ' +
      "other storage); the operator has to inspect the site's state folder.",
  },
};

const withCause = (failure: CoreFailure, cause: unknown): CoreFailure => new CoreFailure(failure.coreError, cause);

function storeErrorOf(error: unknown): StoreError | null {
  if (error instanceof StoreError) return error;
  const cause = error instanceof Error ? error.cause : undefined;
  return cause instanceof StoreError ? cause : null;
}

// Zod's own messages can repeat what the caller sent. Paths are schema keys: inputs are strict
// objects, which report an unknown key at its parent. A `z.record` input would need a decision here.
const INPUT_ISSUE_MESSAGES: Readonly<Record<string, string>> = {
  invalid_type: 'has the wrong type',
  too_small: 'is too short',
  too_big: 'is too long',
  invalid_format: 'has the wrong format',
  invalid_value: 'is not one of the allowed values',
  unrecognized_keys: 'holds an unknown key',
};

function invalidInput(cause: ZodError): CoreFailure {
  const fields = cause.issues.map((issue) => ({
    path: issue.path.join('.'),
    message: INPUT_ISSUE_MESSAGES[issue.code] ?? 'is not valid',
  }));
  return new CoreFailure(
    {
      code: 'INVALID_INPUT',
      category: 'invalid',
      retryable: false,
      message: 'The input of this operation is not valid.',
      fields,
    },
    cause,
  );
}

const fail = (coreError: CoreError, cause: unknown): CoreFailure => new CoreFailure(coreError, cause);

/** Making, resetting and moving a site: the fixed texts of their own tables. */
function siteWorkFailure(cause: unknown): CoreFailure | null {
  if (cause instanceof ProvisioningError) return fail({ code: cause.code, ...PROVISIONING_ERRORS[cause.code] }, cause);
  if (cause instanceof StorageResetError) return fail({ code: cause.code, ...STORAGE_RESET_ERRORS[cause.code] }, cause);
  // A storage move's own errors and the publishing it holds: the fixed texts of the storage table.
  if (cause instanceof MoveError && isStorageErrorCode(cause.code)) return withCause(storageRefusal(cause.code), cause);
  if (cause instanceof PublishingHeldError) return withCause(storageRefusal('STORAGE_MOVE_IN_PROGRESS'), cause);
  return null;
}

/** The project configuration, before a site of it is used. */
function configurationFailure(cause: unknown): CoreFailure | null {
  if (cause instanceof ConfigSelectionError) {
    return fail({ code: cause.code, category: 'invalid', retryable: false, message: cause.message }, cause);
  }
  // A local project entry (no storage) asked for work on a bucket: its text names only the site id.
  if (cause instanceof SiteHasNoStorageError) {
    const { message } = cause;
    return fail({ code: 'SITE_HAS_NO_STORAGE', category: 'refused', retryable: false, message }, cause);
  }
  // Its problems can quote the file, the endpoint and the bucket, and it is read before any grant is checked
  // against a site.
  if (cause instanceof ConfigError) {
    const message = 'The project configuration has problems.';
    return fail({ code: 'SITE_CONFIG_INVALID', category: 'invalid', retryable: false, message }, cause);
  }
  return null;
}

/** What a site is made of: its storage, its code checkout, its bindings and its sources. */
function sitePartFailure(cause: unknown): CoreFailure | null {
  const storeError = storeErrorOf(cause);
  if (storeError) return fail(STORE_ERRORS[storeError.kind], cause);
  if (cause instanceof RepositoryError) {
    const message = REPOSITORY_ERROR_TEXTS[cause.code];
    return fail({ code: cause.code, category: 'refused', retryable: false, message }, cause);
  }
  if (cause instanceof SiteBindingError) {
    const message = SITE_BINDING_TEXTS[cause.code];
    return fail({ code: cause.code, category: 'conflict', retryable: false, message }, cause);
  }
  if (cause instanceof CatalogError) return catalogFailure(cause);
  if (cause instanceof SourceError) {
    const refused = 'The content sources of this site refused this operation.';
    const message = cause.shown ?? SOURCE_ERROR_TEXTS[cause.code] ?? refused;
    return fail({ code: cause.code, category: 'refused', retryable: false, message }, cause);
  }
  return null;
}

/** The publisher and the state it holds. */
function publisherFailure(cause: unknown): CoreFailure | null {
  // Its text names the holder (pid, host name, command), which the operator needs for `--break-lock`; no path.
  if (cause instanceof StateLockedError) {
    return fail({ code: 'STATE_LOCKED', category: 'busy', retryable: true, message: cause.message }, cause);
  }
  // Its text can quote the request and the site's files; its stable code says what failed.
  if (cause instanceof PublishError) {
    return fail(engineError(cause.code, 'The publisher refused this operation.'), cause);
  }
  if (isBusyError(cause)) {
    const message = 'The state of this site is busy; try again.';
    return fail({ code: 'BUSY', category: 'busy', retryable: true, message }, cause);
  }
  return null;
}

/**
 * The failure a client sees for what was raised: by an operation (tRPC keeps a thrown
 * error as `cause`), or by a client reading its sites before it can call one.
 */
export function toCoreFailure(error: unknown): CoreFailure {
  if (error instanceof CoreFailure) return error;
  const cause = error instanceof TRPCError ? error.cause : error;
  if (error instanceof TRPCError && error.code === 'BAD_REQUEST' && cause instanceof ZodError) {
    return invalidInput(cause);
  }
  const known =
    siteWorkFailure(cause) ?? configurationFailure(cause) ?? sitePartFailure(cause) ?? publisherFailure(cause);
  if (known) return known;
  const message = 'The operation failed unexpectedly.';
  return fail({ code: 'INTERNAL', category: 'internal', retryable: false, message }, cause ?? error);
}
