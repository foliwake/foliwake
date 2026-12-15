// The single PUT of a file no larger than one part (file-layer §6.2 "Small"): the body is held in memory (at most
// `partBytes`), its size and SHA-256 compared with the declaration, its format checked, and only then written
// create-only. An object already there must hold the same bytes (putImmutable reads it back).
import { createHash } from 'node:crypto';

import { putImmutable } from '@foliwake/versioned-repository/store';

import { bytesReader, bytesToCheck } from '../byte-reader.js';
import { memorySource } from '../byte-source.js';
import { type CheckRun, checkFormat } from '../check-format.js';
import type { UploadContext } from './context.js';
import type { DeclaredFile, Refusal } from './declared.js';
import { writeReceipt } from './receipts.js';
import { checkStored } from './stored.js';

export type SingleOutcome = { status: 'present'; created: boolean } | { status: 'refused'; refusal: Refusal };

/** The bytes' own problem: size, SHA-256 or format; null when they are the declared file. */
export async function bodyProblem(file: DeclaredFile, body: Uint8Array, run?: CheckRun): Promise<Refusal | null> {
  if (body.byteLength !== file.bytes) {
    return { code: 'UPLOAD_SIZE_MISMATCH', message: `The body has ${body.byteLength} of ${file.bytes} bytes.` };
  }
  if (createHash('sha256').update(body).digest('hex') !== file.sha256) {
    return { code: 'UPLOAD_HASH_MISMATCH', message: 'The body does not have the declared SHA-256.' };
  }
  const loaded = body.subarray(0, bytesToCheck(file.format, file.bytes));
  const reader = bytesReader(loaded, file.bytes);
  const named = { format: file.format, label: 'The uploaded file' };
  const checked = await checkFormat(named, reader, memorySource(body), run);
  return checked.ok ? null : { code: checked.code, message: checked.message };
}

/** Stores a whole small body, checked first; its receipt follows the object. */
export async function storeSingle(context: UploadContext, file: DeclaredFile, body: Uint8Array) {
  const refused = await bodyProblem(file, body, context.run);
  if (refused) return { status: 'refused', refusal: refused } as SingleOutcome;
  const { store } = context.site;
  const written = await putImmutable(store, file.key, body, file.format.contentType);
  // An object that was there already is read and hashed before a receipt names it (stored.ts), never by its ETag.
  const problem = written.created ? null : await checkStored(store, file, context.run);
  if (problem) return { status: 'refused', refusal: problem } as SingleOutcome;
  await writeReceipt(store, file);
  return { status: 'present', created: written.created } as SingleOutcome;
}
