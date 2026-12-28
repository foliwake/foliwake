// The single PUT of a file no larger than one part (file-layer §6.2 "Small"): the body is held in memory (at most
// `partBytes`), its size and SHA-256 compared with the declaration, its format checked, and only then written
// create-only. An object already there must hold the same bytes (putImmutable reads it back). An original is sent this
// way only, at most its kind's limit, and stored at its key of the private class (originals.ts).
import { createHash } from 'node:crypto';

import { putImmutable } from '@foliwake/versioned-repository/store';

import { bytesReader, bytesToCheck } from '../byte-reader.js';
import { memorySource } from '../byte-source.js';
import { type CheckRun, checkFormat } from '../check-format.js';
import type { FileFacts } from '../facts.js';
import type { UploadContext } from './context.js';
import { withWayOut } from './catalog-files.js';
import type { DeclaredFile, Refusal } from './declared.js';
import { writeReceipt } from './receipts.js';
import { inStepTime } from './step-time.js';
import { checkStored } from './stored.js';

export type SingleOutcome = { status: 'present'; created: boolean } | { status: 'refused'; refusal: Refusal };

/** What a body's check found: why it is refused, or the facts its format's check found (none for most formats). */
type BodyCheck = { refusal: Refusal } | { refusal: null; facts: FileFacts | undefined };

/** The bytes' own problem: size, SHA-256 or format; else the facts of the declared file. */
export async function checkBody(file: DeclaredFile, body: Uint8Array, run?: CheckRun): Promise<BodyCheck> {
  if (body.byteLength !== file.bytes) {
    const message = `The body has ${body.byteLength} of ${file.bytes} bytes.`;
    return { refusal: { code: 'UPLOAD_SIZE_MISMATCH', message } };
  }
  if (createHash('sha256').update(body).digest('hex') !== file.sha256) {
    return { refusal: { code: 'UPLOAD_HASH_MISMATCH', message: 'The body does not have the declared SHA-256.' } };
  }
  const loaded = body.subarray(0, bytesToCheck(file.format, file.bytes));
  const reader = bytesReader(loaded, file.bytes);
  const named = { format: file.format, label: 'The uploaded file' };
  const checked = await checkFormat(named, reader, memorySource(body), run);
  if (!checked.ok) return { refusal: withWayOut(file, { code: checked.code, message: checked.message }) };
  return { refusal: null, facts: checked.facts };
}

/**
 * Stores a whole small body (or an original, at its key of the private class), checked first; its receipt follows. All
 * of it in the time of a step: an original holds its bytes of the shared budget meanwhile.
 */
export const storeSingle = (context: UploadContext, file: DeclaredFile, body: Uint8Array): Promise<SingleOutcome> =>
  inStepTime(context, file, (timed, ends) => storeBody(timed, { file, body }, ends));

async function storeBody(
  context: UploadContext,
  { file, body }: { file: DeclaredFile; body: Uint8Array },
  ends: AbortSignal,
) {
  const checked = await checkBody(file, body, context.run);
  if (checked.refusal) return { status: 'refused', refusal: checked.refusal } as SingleOutcome;
  ends.throwIfAborted();
  const { store } = context.site;
  const written = await putImmutable(store, file.key, body, file.format.contentType);
  // An object that was there already is read and hashed before a receipt names it (stored.ts), never by its ETag.
  const problem = written.created ? null : await checkStored(store, file, context.run);
  if (problem) return { status: 'refused', refusal: problem } as SingleOutcome;
  ends.throwIfAborted();
  await writeReceipt(store, file, checked.facts);
  return { status: 'present', created: written.created } as SingleOutcome;
}
