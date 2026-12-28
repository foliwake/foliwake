// The batch check (file-layer §6.1): for each declared file, `present` (stored, checked, nothing to send), `missing`
// (with where to upload it), `uploading` (another caller's session is sending it now, by its upload claim: ask again
// later), `verifying` or `unverified` (a large indexed file that is stored without a receipt: its whole check runs
// here, or not; large-state.ts) or `refused` (before any byte). The shape follows the Git LFS batch API. No claim of
// the collector is written yet (slice 10a-1, file-layer §11.5): nothing is deleted before then, so the `claim` field is
// absent. `operation: "check"` (slice 4d, `foliwake asset status`) begins no upload session, ends none, claims nothing
// and starts no check of a large file, so asking about a file never makes another uploader wait.
import { mapBounded } from '../../shared/bounded.js';
import { type ClaimAnswer, claimUpload, dropUnneeded, endOwnRedeclared, endUnfinished } from './claims.js';
import { type UploadContext, isLarge, modeOf, overFallbackLimit } from './context.js';
import { declareFor } from './catalog-files.js';
import type { DeclaredFile, Refusal } from './declared.js';
import { type UploadSessionRecord, nextPartOf, partCountOf } from './sessions.js';
import { type Unaccepted, startCheck, stateOf } from './large-state.js';
import { sweepUploadsNow } from './open-uploads.js';
import { scratchRefusal } from './scratch-space.js';
import { sweepScratchNow } from './scratch-sweep.js';
import { storedState } from './stored.js';

/** At most this many objects per batch (file-layer §6.1). */
export const MAX_BATCH_OBJECTS = 1000;
/** How many objects of one batch are looked up at once. */
const LOOKUPS_AT_ONCE = 8;
/** How long a caller waits before it asks again about a file another caller is uploading, in seconds. */
export const RETRY_AFTER_S = 5;

/** Where the client sends a file: one PUT of the whole body, or the parts of a session. */
export type UploadAction =
  | { href: string; method: 'PUT' }
  | { href: string; partBytes: number; nextPart: number; parts: number; expiresAt: string };

/** What the batch is for: uploading the missing files, or only asking about them (begins nothing). */
export type BatchOperation = 'upload' | 'check';

export type ObjectAnswer =
  | { sha256: string; status: 'present' }
  | ({ sha256: string } & Unaccepted)
  | { sha256: string; status: 'missing'; upload: UploadAction }
  | { sha256: string; status: 'uploading'; retryAfter: number; progress: { received: number; parts: number } }
  | ({ sha256: string; status: 'refused' } & Refusal);

/** One object's answer in a `check` batch: what the store has; nothing begun. */
export type CheckAnswer =
  | { sha256: string; status: 'present' | 'missing' }
  | ({ sha256: string } & Unaccepted)
  | ({ sha256: string; status: 'refused' } & Refusal);

/** How the routes name upload addresses (files-routes.ts). */
export interface UploadLinks {
  single(file: DeclaredFile): string;
  session(id: string): string;
}

/** A session's upload action. */
export function sessionAction(links: UploadLinks, session: UploadSessionRecord): UploadAction {
  const { partBytes, expiresAt } = session;
  return {
    href: links.session(session.id),
    partBytes,
    nextPart: nextPartOf(session),
    parts: partCountOf(session),
    expiresAt,
  };
}

/** The SHA-256 an answer repeats: as declared when it is a string. */
const declaredSha = (sha256: unknown): string => (typeof sha256 === 'string' ? sha256 : '');

const refusedAnswer = (sha256: unknown, refusal: Refusal): ObjectAnswer => ({
  sha256: declaredSha(sha256),
  status: 'refused',
  ...refusal,
});

// A store that can take a large file only whole, in memory (none of the built-in ones).
const STORE_CANNOT_STREAM: Refusal = {
  code: 'FILE_STORE_CANNOT_STREAM',
  message: "This site's store cannot take a file larger than one part; use a built-in store.",
};

type ClaimedSession = Extract<ClaimAnswer, { use: UploadSessionRecord }>;

// A new session for a file another upload stored between the first look and the claim: ended, and what the store has.
async function storedMeanwhile(context: UploadContext, file: DeclaredFile, claimed: ClaimedSession) {
  if (!claimed.fresh) return null;
  const stored = await storedState(context.site.store, file, context.settings.verifyExisting, context.run);
  if (stored.status !== 'present' && stored.status !== 'unverified') return null;
  await dropUnneeded(context, claimed.use);
  return stored.status;
}

/** The most parts one upload has (S3 numbers 10,000 parts, and retries take numbers too: parts.ts). */
const MAX_PARTS = 5000;

const OVER_FALLBACK: Refusal = {
  code: 'FILE_STORE_FALLBACK_LIMIT',
  message: "This site's store does not complete multipart uploads create-only; it takes files of at most 100 MiB.",
};

const TOO_MANY_PARTS: Refusal = {
  code: 'FILE_TOO_MANY_PARTS',
  message: `A file is uploaded in at most ${MAX_PARTS} parts; this one would need more.`,
};

const NEEDS_MULTIPART: Refusal = {
  code: 'FILE_STORE_NO_MULTIPART',
  message:
    "This site's store cannot take an indexed file of this size: it needs multipart uploads that never replace a " +
    'file. Use an S3-compatible store that has them, or split the data into smaller files.',
};

/** Why this site's store cannot take a file larger than one part; null when it can. */
async function storeRefusal(context: UploadContext, file: DeclaredFile): Promise<Refusal | null> {
  const { store } = context.site;
  if (!store.putStreamCreateOnly) return STORE_CANNOT_STREAM;
  if (Math.ceil(file.bytes / context.settings.partBytes) > MAX_PARTS) return TOO_MANY_PARTS;
  if (isLarge(file, context.run)) {
    return (await modeOf(store, file, context.run)) === 'multipart' ? null : NEEDS_MULTIPART;
  }
  return (await overFallbackLimit(store, file)) ? OVER_FALLBACK : null;
}

// A file that is stored: accepted, or a large one whose check this upload starts.
function storedAnswer(context: UploadContext, file: DeclaredFile, status: 'present' | 'unverified'): ObjectAnswer {
  const { sha256 } = file;
  return status === 'present' ? { sha256, status } : { sha256, ...startCheck(context, file, 'unknown') };
}

// A session this call began, for a file the server's disk has no room for: ended again. One that goes on was promised
// its room with its first part (scratch-space.ts).
async function withoutRoom(context: UploadContext, file: DeclaredFile, claimed: ClaimedSession) {
  const full = claimed.fresh ? await scratchRefusal(context, file) : null;
  if (full !== null) await dropUnneeded(context, claimed.use);
  return full;
}

// Where a missing file goes: one PUT up to a part's size; else a session (or wait for another caller's).
async function missingAnswer(context: UploadContext, links: UploadLinks, file: DeclaredFile): Promise<ObjectAnswer> {
  const { sha256 } = file;
  if (file.bytes <= context.settings.partBytes) {
    await endOwnRedeclared(context, file);
    return { sha256, status: 'missing', upload: { href: links.single(file), method: 'PUT' } };
  }
  const unfit = await storeRefusal(context, file);
  if (unfit !== null) return refusedAnswer(sha256, unfit);
  const claimed = await claimUpload(context, file);
  if ('use' in claimed) {
    const status = await storedMeanwhile(context, file, claimed);
    if (status !== null) return storedAnswer(context, file, status);
    const full = await withoutRoom(context, file, claimed);
    if (full !== null) return refusedAnswer(sha256, full);
    return { sha256, status: 'missing', upload: sessionAction(links, claimed.use) };
  }
  const progress = { received: claimed.wait.parts.length, parts: partCountOf(claimed.wait) };
  return { sha256, status: 'uploading', retryAfter: RETRY_AFTER_S, progress };
}

/** One object of the request, judged by what the batch is for. */
const declaredIn = ({ purpose, site }: UploadContext, { sha256, bytes, ext }: Record<string, unknown>) =>
  declareFor(purpose, site, { sha256, bytes, ext });

/** The answer of a `check` batch for one declared object: what the store has, nothing begun or ended. */
async function checkAnswerFor(context: UploadContext, input: Record<string, unknown>): Promise<CheckAnswer> {
  const declared = declaredIn(context, input);
  if (!declared.ok) return { sha256: declaredSha(input.sha256), status: 'refused', ...declared.refusal };
  const { file } = declared;
  const state = await stateOf(context, file);
  if (state.status === 'refused') return { sha256: file.sha256, status: 'refused', ...state.refusal };
  return { sha256: file.sha256, ...state };
}

/** The answer for one declared object. */
async function answerFor(
  context: UploadContext,
  links: UploadLinks,
  input: Record<string, unknown>,
): Promise<ObjectAnswer> {
  const declared = declaredIn(context, input);
  if (!declared.ok) return refusedAnswer(input.sha256, declared.refusal);
  const { file } = declared;
  const stored = await storedState(context.site.store, file, context.settings.verifyExisting, context.run);
  if (stored.status === 'refused') return refusedAnswer(file.sha256, stored.refusal);
  if (stored.status === 'missing') return missingAnswer(context, links, file);
  await endUnfinished(context, file);
  return storedAnswer(context, file, stored.status);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** A batch request: what it is for and the objects it names. */
export interface BatchRequest {
  operation: BatchOperation;
  objects: Record<string, unknown>[];
}

const OPERATION_WORDS = 'operation must be "upload" or "check"; downloads are not offered yet.';

/** The operation and objects of a batch request, or why the request is refused as a whole. */
export function batchObjects(body: Record<string, unknown>): BatchRequest | string {
  const { operation, objects } = body;
  if (operation !== 'upload' && operation !== 'check') return OPERATION_WORDS;
  if (!Array.isArray(objects) || objects.length === 0) return 'objects must be a non-empty list.';
  if (objects.length > MAX_BATCH_OBJECTS) return `A batch names at most ${MAX_BATCH_OBJECTS} objects.`;
  if (!objects.every(isObject)) return 'Each object must be {"sha256", "bytes", "ext"}.';
  return { operation, objects };
}

/** The batch answer: one entry per declared object, in order. */
export async function answerBatch(
  context: UploadContext,
  links: UploadLinks,
  objects: Record<string, unknown>[],
  operation: BatchOperation = 'upload',
) {
  if (operation === 'check') {
    const answers = await mapBounded(objects, LOOKUPS_AT_ONCE, (object) => checkAnswerFor(context, object));
    return { objects: answers };
  }
  await sweepScratchNow(context);
  await sweepUploadsNow(context);
  const answers = await mapBounded(objects, LOOKUPS_AT_ONCE, (object) => answerFor(context, links, object));
  return { objects: answers };
}
