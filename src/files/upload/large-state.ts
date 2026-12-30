// What an upload request is told of a large file (context.ts isLarge). An upload that finds it stored without a receipt
// starts its check (startCheck); a question never does (stateOf).
import { withWayOut } from './catalog-files.js';
import { type UploadContext, isReadApart } from './context.js';
import type { DeclaredFile, Refusal } from './declared.js';
import type { KnownCheck } from './large-checks.js';
import { type KnownBytes, type StoredState, storedState } from './stored.js';

/** How long a caller waits before it asks again about a check that runs, in seconds. */
export const CHECK_POLL_S = 5;

/**
 * A large file that is stored and not accepted. `verifying`: its check runs here. `unverified`: nothing is claimed;
 * with a code, why: FILE_CHECK_BUSY (another file is being checked, ask the upload batch again after `retryAfter`) or
 * CHECK_UNFINISHED (the check here ended without a verdict).
 */
export type Unaccepted =
  { status: 'verifying'; retryAfter: number } | ({ status: 'unverified'; retryAfter?: number } & Partial<Refusal>);

/** A stored file whose check refused it a while ago. */
export type RefusedNow = { status: 'refused' } & Refusal;

const BUSY: Unaccepted = {
  status: 'unverified',
  code: 'FILE_CHECK_BUSY',
  message: 'The file is stored; another large file is being checked first. Ask again later.',
  retryAfter: CHECK_POLL_S,
};

const VERIFYING: Unaccepted = { status: 'verifying', retryAfter: CHECK_POLL_S };

const started = (context: UploadContext, file: DeclaredFile, bytes: KnownBytes): Unaccepted =>
  context.largeChecks.start(context.site, file, bytes) === 'verifying' ? VERIFYING : BUSY;

/** Starts the check of a large file this request wrote: what was found of an object that is gone says nothing of it. */
export const startNewCheck = (context: UploadContext, file: DeclaredFile): Unaccepted =>
  started(context, file, 'written-now');

/**
 * Starts the check of a stored large file without a receipt, or joins the one that runs. One that was refused is not
 * checked again while the refusal is remembered (large-checks.ts): asking again and again would keep every other file
 * waiting.
 */
export function startCheck(context: UploadContext, file: DeclaredFile): Unaccepted | RefusedNow {
  const known = context.largeChecks.known(context.site, file);
  if (known?.status === 'refused') return { status: 'refused', ...withWayOut(file, known.refusal) };
  return started(context, file, 'unknown');
}

function stateOfCheck(file: DeclaredFile, known: KnownCheck): StoredState | Unaccepted {
  if (known.status === 'verifying') return VERIFYING;
  return known.status === 'refused' ? { ...known, refusal: withWayOut(file, known.refusal) } : known;
}

/**
 * What the store has of the file and, for a large one without a receipt, what this process knows of its check. The
 * receipt always wins. The check is asked about first: one that ends between the two reads then shows as its receipt or
 * as still running, never as unknown.
 */
export async function stateOf(context: UploadContext, file: DeclaredFile): Promise<StoredState | Unaccepted> {
  const known = isReadApart(file, context.run) ? context.largeChecks.known(context.site, file) : null;
  const stored = await storedState(context.site.store, file, context.settings.verifyExisting, context.run);
  return stored.status === 'unverified' && known !== null ? stateOfCheck(file, known) : stored;
}
