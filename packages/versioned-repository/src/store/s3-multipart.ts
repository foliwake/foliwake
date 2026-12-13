// Multipart writes of an S3 store (types.ts MultipartStore; file-layer §6.2, slice 4c).
//
// CreateMultipartUpload, UploadPart, CompleteMultipartUpload with If-None-Match: * and AbortMultipartUpload. A part
// is streamed like a streamed PUT (s3-stream-put.ts sendGuarded): held to its declared size and SHA-256, which is its
// signed payload hash, so no part with other bytes is ever complete at the store. Completion is conditional where
// the store supports it (AWS S3 and R2: a 412, or an error inside a 200 answer); a store that ignores the condition
// overwrites the key with the same verified bytes, so the caller looks first (head) and treats that as `exists`.
// No request is retried here except a throttled one (429), as the adapter's other small requests.
import { StoreError } from './errors.js';
import { type S3Answer, s3ErrorCode } from './s3-errors.js';
import type { RequestParts } from './s3-signing.js';
import { type StreamedSendDeps, sendGuarded } from './s3-stream-put.js';
import { cancelQuietly, declarationOf } from './stream-body.js';
import type { MultipartStore, PutCreateOnlyResult, StoredPart, StreamPutOptions } from './types.js';

/** What the multipart members need of their S3 store (s3.ts). */
export interface MultipartDeps extends StreamedSendDeps {
  objectUrl(key: string): string;
  /** One small request, sent again only when throttled (s3.ts sendThrottled). */
  request(
    op: string,
    key: string,
    url: string,
    init: { method: string; headers?: Record<string, string>; body?: Uint8Array; write: boolean },
  ): Promise<S3Answer>;
  /** Signs a request to `url` (s3.ts signedRequest). */
  sign(op: string, key: string, url: string, parts: RequestParts): Promise<Request>;
  tokenOf(answer: S3Answer, op: string, key: string): string;
  unexpected(op: string, key: string, answer: S3Answer, write: boolean): StoreError;
}

const UPLOAD_ID = /<UploadId>([^<]+)<\/UploadId>/;

const xmlEscape = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The CompleteMultipartUpload body naming `parts` in order. */
export function completionXml(parts: readonly StoredPart[]): string {
  const named = parts.map(
    ({ partNumber, token }) => `<Part><PartNumber>${partNumber}</PartNumber><ETag>${xmlEscape(token)}</ETag></Part>`,
  );
  return `<CompleteMultipartUpload>${named.join('')}</CompleteMultipartUpload>`;
}

const uploadQuery = (uploadId: string) => `uploadId=${encodeURIComponent(uploadId)}`;

function checkPartNumber(key: string, partNumber: number): void {
  const isPartNumber = Number.isSafeInteger(partNumber) && partNumber >= 1 && partNumber <= 10_000;
  if (!isPartNumber) throw new TypeError(`putPart ${key}: part number must be 1 to 10000, got ${partNumber}`);
}

const ETAG_IN_BODY = /<ETag>([^<]+)<\/ETag>/;

// The completed object's ETag: in the answer's body (S3), or as its header.
function completedToken(deps: MultipartDeps, key: string, answer: S3Answer): string {
  const inBody = ETAG_IN_BODY.exec(answer.body.toString('utf8'))?.[1];
  if (inBody)
    return inBody
      .replace(/&quot;/g, '"')
      .replace(/&#34;/g, '"')
      .replace(/&amp;/g, '&');
  return deps.tokenOf(answer, 'completeMultipart', key);
}

// A completion answer: S3 may answer 200 and put the error in the body (the request ran long).
function completionOf(deps: MultipartDeps, key: string, answer: S3Answer): PutCreateOnlyResult {
  const code = s3ErrorCode(answer.body.toString('utf8'));
  const failedInside = answer.status === 200 && /<Error>/.test(answer.body.toString('utf8'));
  if (answer.status === 412 || (failedInside && code === 'PreconditionFailed')) return { status: 'exists' };
  if (answer.status === 200 && !failedInside) return { status: 'created', token: completedToken(deps, key, answer) };
  if (code === 'InvalidPart' || code === 'InvalidPartOrder' || code === 'NoSuchUpload') {
    throw new StoreError('unavailable', `completeMultipart ${key}: ${code}; nothing was stored`, {
      status: answer.status,
    });
  }
  throw deps.unexpected('completeMultipart', key, answer, true);
}

async function createUpload(deps: MultipartDeps, key: string, contentType: string) {
  const url = `${deps.objectUrl(key)}?uploads`;
  const headers = { 'Content-Type': contentType };
  const answer = await deps.request('createMultipart', key, url, { method: 'POST', headers, write: true });
  const uploadId = UPLOAD_ID.exec(answer.body.toString('utf8'))?.[1];
  if (answer.status !== 200) throw deps.unexpected('createMultipart', key, answer, true);
  if (!uploadId) throw new StoreError('unsupported', `createMultipart ${key}: the answer names no upload id`);
  return { uploadId };
}

async function putOnePart(
  deps: MultipartDeps,
  target: { key: string; uploadId: string; partNumber: number },
  body: ReadableStream<Uint8Array>,
  options: StreamPutOptions,
) {
  const { key, uploadId, partNumber } = target;
  const declared = await checkedPart(key, partNumber, body, options);
  const url = `${deps.objectUrl(key)}?partNumber=${partNumber}&${uploadQuery(uploadId)}`;
  const headers = { 'Content-Length': String(declared.bytes), 'X-Amz-Content-Sha256': declared.sha256 };
  const sign = (parts: RequestParts) => deps.sign('putPart', key, url, parts);
  const request = { key, label: `putPart ${key} ${partNumber}`, op: 'putPart', headers, sign };
  const { answer, guarded } = await sendGuarded(deps, request, body, declared);
  if (answer.status === 200 && guarded.complete() && answer.bodyWritten !== false) {
    return { token: deps.tokenOf(answer, 'putPart', key) };
  }
  throw deps.unexpected('putPart', key, answer, guarded.complete());
}

// The part's declaration, checked; a body that will not be sent is cancelled.
async function checkedPart(
  key: string,
  partNumber: number,
  body: ReadableStream<Uint8Array>,
  options: StreamPutOptions,
) {
  try {
    checkPartNumber(key, partNumber);
    return declarationOf(options);
  } catch (error) {
    await cancelQuietly(body, error);
    throw error;
  }
}

async function completeUpload(deps: MultipartDeps, key: string, uploadId: string, parts: readonly StoredPart[]) {
  const url = `${deps.objectUrl(key)}?${uploadQuery(uploadId)}`;
  const headers = { 'If-None-Match': '*', 'Content-Type': 'application/xml' };
  const body = new TextEncoder().encode(completionXml(parts));
  const answer = await deps.request('completeMultipart', key, url, { method: 'POST', headers, body, write: true });
  return completionOf(deps, key, answer);
}

async function abortUpload(deps: MultipartDeps, key: string, uploadId: string): Promise<void> {
  const url = `${deps.objectUrl(key)}?${uploadQuery(uploadId)}`;
  const answer = await deps.request('abortMultipart', key, url, { method: 'DELETE', write: true });
  if (answer.status === 204 || answer.status === 200 || answer.status === 404) return;
  throw deps.unexpected('abortMultipart', key, answer, true);
}

/** The multipart members of an S3 store. */
export function s3Multipart(deps: MultipartDeps): MultipartStore {
  return {
    createMultipart: (key, { contentType = 'application/octet-stream' } = {}) => createUpload(deps, key, contentType),
    putPart: (key, uploadId, partNumber, body, options) =>
      putOnePart(deps, { key, uploadId, partNumber }, body, options),
    completeMultipartCreateOnly: (key, uploadId, parts) => completeUpload(deps, key, uploadId, parts),
    abortMultipart: (key, uploadId) => abortUpload(deps, key, uploadId),
  };
}
