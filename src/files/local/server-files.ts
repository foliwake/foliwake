// The read side of the files API for the CLI's file commands (docs/contracts/files-api.md): the `check` batch (what
// the store has, nothing begun; slice 4d) and the download of a stored file. Uploads are src/files/upload/client.ts.
import { Readable } from 'node:stream';

import type { CheckAnswer } from '../upload/batch-answers.js';
import { MAX_BATCH_OBJECTS } from '../upload/batch.js';
import { type UploadClientOptions, UploadClientError, call, ownUrl, unexpectedAnswer } from '../upload/client-http.js';

/** A stored file as the CLI names it: its SHA-256, size and extension (without the dot). */
export interface BlobId {
  sha256: string;
  bytes: number;
  ext: string;
}

const filesUrl = (options: UploadClientOptions): string =>
  `${options.origin}/api/sites/${encodeURIComponent(options.site)}/files`;

const STATUSES = new Set(['present', 'missing', 'verifying', 'unverified', 'refused']);

const fitsBlob = (answer: CheckAnswer, blob: BlobId): boolean =>
  answer !== null &&
  typeof answer === 'object' &&
  answer.sha256 === blob.sha256 &&
  STATUSES.has(answer.status) &&
  (answer.status !== 'refused' || typeof answer.code === 'string');

async function checkGroup(options: UploadClientOptions, blobs: readonly BlobId[]): Promise<CheckAnswer[]> {
  const objects = blobs.map(({ sha256, bytes, ext }) => ({ sha256, bytes, ext }));
  const body = JSON.stringify({ operation: 'check', objects });
  const headers = { 'content-type': 'application/json' };
  const answer = await call(options, `${filesUrl(options)}/batch`, { method: 'POST', headers, body });
  const answers = answer.objects;
  const fits = Array.isArray(answers) && answers.length === blobs.length;
  if (!fits || !answers.every((each, index) => fitsBlob(each as CheckAnswer, blobs[index] as BlobId))) {
    throw unexpectedAnswer(200, 'without one answer of a known shape per file, about that file');
  }
  return answers as CheckAnswer[];
}

/** What the site's store has of each blob, in order (see CheckAnswer). Nothing is begun. */
export async function checkBlobs(options: UploadClientOptions, blobs: readonly BlobId[]): Promise<CheckAnswer[]> {
  const answers: CheckAnswer[] = [];
  for (let at = 0; at < blobs.length; at += MAX_BATCH_OBJECTS) {
    answers.push(...(await checkGroup(options, blobs.slice(at, at + MAX_BATCH_OBJECTS))));
  }
  return answers;
}

/** The stored file's bytes as a stream (the caller checks their SHA-256 before it keeps them). */
export async function downloadBlob(options: UploadClientOptions, blob: BlobId): Promise<Readable> {
  const url = ownUrl(options, `${filesUrl(options)}/${blob.sha256}.${blob.ext}`);
  const headers = { authorization: `Bearer ${options.token}` };
  const response = await (options.fetch ?? globalThis.fetch)(url, { headers });
  if (!response.ok || response.body === null) {
    const body = (await response.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
    const { code = 'HTTP_ERROR', message = '' } = body.error ?? {};
    throw new UploadClientError(response.status, code, message);
  }
  return Readable.fromWeb(response.body as never);
}
