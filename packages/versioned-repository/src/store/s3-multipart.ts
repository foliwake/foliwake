// Multipart writes of an S3 store (types.ts MultipartStore; file-layer §6.2, slice 4c).
//
// CreateMultipartUpload, UploadPart, CompleteMultipartUpload with If-None-Match: * and AbortMultipartUpload. A part
// is streamed like a streamed PUT (s3-stream-put.ts sendGuarded): held to its declared size and SHA-256, which is its
// signed payload hash, so no part with other bytes is ever complete at the store. Completion is conditional where
// the store supports it (AWS S3 and R2: a 412, or an error inside a 200 answer); a store that ignores the condition
// overwrites the key with the same verified bytes, so the caller looks first (head) and treats that as `exists`.
// No request is retried here except a throttled one (429), as the adapter's other small requests.
import { MultipartUploadGone, StoreError } from './errors.js';
import type { S3Answer } from './s3-errors.js';
import { type XmlDocument, readXml } from './s3-xml.js';
import { type CompletionProbeDeps, conditionalCompletion } from './s3-multipart-probe.js';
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

// The completed object's ETag: the result's ETag child (never empty), or the answer's header when it has none.
function completedToken(deps: MultipartDeps, key: string, answer: S3Answer, result: XmlDocument): string | null {
  const inResult = result.children.get('ETag');
  if (inResult === undefined) return deps.tokenOf(answer, 'completeMultipart', key);
  return inResult === null || inResult.trim() === '' ? null : inResult.trim(); // markup or nothing: no token
}

const notStored = (key: string, code: string, status: number) =>
  new StoreError('unavailable', `completeMultipart ${key}: ${code}; nothing was stored`, { status });

/** Codes that prove the completion did nothing. */
const NOT_COMPLETED = new Set(['InvalidPart', 'InvalidPartOrder', 'NoSuchUpload', 'EntityTooSmall']);

// A 200 whose body is neither a whole completion result nor an error document: the outcome is unknown.
const unclear = (key: string) =>
  new StoreError('ambiguous', `completeMultipart ${key}: an answer that is neither a result nor an error`, {
    status: 200,
  });

// A 200 with a body: created only by a whole CompleteMultipartUploadResult with one ETag; an error document
// (S3 sends one with a 200 when the request ran long) as the error it is; anything else unknown.
function answerOf200(deps: MultipartDeps, key: string, answer: S3Answer, text: string): PutCreateOnlyResult {
  const document = readXml(text);
  const code = errorCodeOf(document);
  if (code === 'PreconditionFailed') return { status: 'exists' };
  if (document?.root === 'Error') return failureOf(deps, key, { ...answer, status: 500 }, code);
  const token = document?.root === 'CompleteMultipartUploadResult' ? completedToken(deps, key, answer, document) : null;
  if (token === null) throw unclear(key);
  return { status: 'created', token };
}

/**
 * The code of an S3 error document: the direct child `Code` of its root `Error`. A code quoted elsewhere (a gateway's
 * diagnostic of another answer) is none: it proves nothing about this request.
 */
function errorCodeOf(document: XmlDocument | null): string | null {
  return document?.root === 'Error' ? (document.children.get('Code') ?? null) : null;
}

/** Whether the store says the upload is gone: a 404 whose body is an S3 error document with the code NoSuchUpload. */
function isUploadGone(answer: S3Answer): boolean {
  return answer.status === 404 && errorCodeOf(readXml(answer.body.toString('utf8'))) === 'NoSuchUpload';
}

// A refusal: `exists` for a failed condition (a 412), nothing stored for a code that proves it, else the adapter's
// answer.
function failureOf(deps: MultipartDeps, key: string, answer: S3Answer, code: string | null): PutCreateOnlyResult {
  if (answer.status === 412) return { status: 'exists' };
  if (isUploadGone(answer)) throw new MultipartUploadGone(`completeMultipart ${key}: NoSuchUpload`, answer);
  if (code !== null && NOT_COMPLETED.has(code)) throw notStored(key, code, answer.status);
  throw deps.unexpected('completeMultipart', key, answer, true);
}

/** A completion answer (see answerOf200 and failureOf); other statuses keep their own meaning. */
export function completionOf(deps: MultipartDeps, key: string, answer: S3Answer): PutCreateOnlyResult {
  const text = answer.body.toString('utf8');
  if (answer.status === 200) return answerOf200(deps, key, answer, text);
  return failureOf(deps, key, answer, errorCodeOf(readXml(text)));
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
  const md5: Record<string, string> = options.contentMd5 ? { 'Content-MD5': options.contentMd5 } : {};
  const headers = { 'Content-Length': String(declared.bytes), 'X-Amz-Content-Sha256': declared.sha256, ...md5 };
  const sign = (parts: RequestParts) => deps.sign('putPart', key, url, parts);
  const request = { key, label: `putPart ${key} ${partNumber}`, op: 'putPart', headers, sign };
  const { answer, guarded } = await sendGuarded(deps, request, body, declared);
  if (answer.status === 200 && guarded.complete() && answer.bodyWritten !== false) {
    return { token: deps.tokenOf(answer, 'putPart', key) };
  }
  if (isUploadGone(answer)) {
    throw new MultipartUploadGone(`putPart ${key} ${partNumber}: NoSuchUpload`, answer);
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

/** The multipart members of an S3 store; `probe` is what the completion probe needs besides them. */
export function s3Multipart(deps: MultipartDeps, probe: Omit<CompletionProbeDeps, 'multipart'>): MultipartStore {
  const members = {
    createMultipart: (key, { contentType = 'application/octet-stream' } = {}) => createUpload(deps, key, contentType),
    putPart: (key, uploadId, partNumber, body, options) =>
      putOnePart(deps, { key, uploadId, partNumber }, body, options),
    completeMultipartCreateOnly: (key, uploadId, parts) => completeUpload(deps, key, uploadId, parts),
    abortMultipart: (key: string, uploadId: string) => abortUpload(deps, key, uploadId),
  } satisfies Omit<MultipartStore, 'multipartCreateOnly'>;
  return { ...members, multipartCreateOnly: () => conditionalCompletion({ ...probe, multipart: members }) };
}
