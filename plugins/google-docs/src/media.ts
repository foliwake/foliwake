// Image bytes of a Google document (`@foliwake/google-docs/media`): fetched from the image's short-lived
// `contentUri` (a capability URL, fetched without the Authorization header and never written anywhere), typed
// by their leading bytes (the engine's raster types only), retained in the scan, never re-encoded.
import { createHash } from 'node:crypto';

import type { OperationContext } from 'foliwake/plugin-api';

import { download, REINSERT_FIX, requireImageType } from './image-download.js';
import { isImageHost, locationProblem } from './image-hosts.js';
import { SourceFailure } from './source-failure.js';
import { reportThrottling } from './throttling.js';

/** Media type and file extension of an image. */
export interface ImageType {
  mediaType: string;
  extension: string;
}

/** Media type and file extension from the image's leading bytes, or null. */
export function sniffImage(bytes: Uint8Array): ImageType | null {
  const b = (i: number) => bytes[i] ?? -1;
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  const pngTail = b(4) === 0x0d && b(5) === 0x0a && b(6) === 0x1a && b(7) === 0x0a;
  if (bytes.length >= 8 && b(0) === 0x89 && ascii(1, 4) === 'PNG' && pngTail) {
    return { mediaType: 'image/png', extension: 'png' };
  }
  if (bytes.length >= 3 && b(0) === 0xff && b(1) === 0xd8 && b(2) === 0xff) {
    return { mediaType: 'image/jpeg', extension: 'jpg' };
  }
  if (bytes.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) {
    return { mediaType: 'image/gif', extension: 'gif' };
  }
  if (bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') {
    return { mediaType: 'image/webp', extension: 'webp' };
  }
  if (bytes.length >= 12 && ascii(4, 8) === 'ftyp' && ['avif', 'avis'].includes(ascii(8, 12))) {
    return { mediaType: 'image/avif', extension: 'avif' };
  }
  return null;
}

/** Why an image `contentUri` is not fetched, or null when it is (see the host list in image-hosts.ts). */
export function imageUriProblem(uri: string): string | null {
  return locationProblem(uri, isImageHost);
}

/** Whether `uri` is an https URL on one of Google's image hosts. */
export function isGoogleImageUri(uri: string): boolean {
  return imageUriProblem(uri) === null;
}

/** A stable short name for an inline object of a page. */
export function mediaBaseName(nativeId: string, objectId: string): string {
  return createHash('sha256').update(`${nativeId}\u0000${objectId}`).digest('hex').slice(0, 20);
}

/** The failure for an answer other than 200, or null for a 200. */
function statusFailure(op: OperationContext, response: Response): SourceFailure | null {
  const status = response.status;
  if (status === 404 || status === 403 || status === 410) {
    const message =
      `an image of the document could not be downloaded (HTTP ${status}); ` +
      "its link may have expired or the document's sharing changed";
    return new SourceFailure('SOURCE_UNAVAILABLE', message, {
      retryable: true,
      fix: 'Sync again; if it persists, re-insert the image.',
    });
  }
  // Throttling of the image host (no credential: the engine accounts it as anonymous, google-content family).
  if (status === 429) {
    return new SourceFailure('SOURCE_RATE_LIMITED', 'Google rate-limited an image download (HTTP 429)', {
      retryable: true,
      retryAfterMs: reportThrottling(op, response),
    });
  }
  if (status !== 200) {
    const message = `an image of the document could not be downloaded (HTTP ${status})`;
    return new SourceFailure('SOURCE_UNAVAILABLE', message, { retryable: status >= 500 });
  }
  return null;
}

/** The size limit failure of an image of `size` bytes. */
function tooLarge(op: OperationContext, size: number): SourceFailure {
  return new SourceFailure('SOURCE_LIMIT_EXCEEDED', `an image has ${size} bytes (limit ${op.limits.maxMediaBytes})`, {
    retryable: false,
    fix: 'Insert a smaller image.',
  });
}

/** Fetches one image. Failures carry no URL. */
export async function fetchImage(
  op: OperationContext,
  contentUri: string,
): Promise<{ bytes: Uint8Array; mediaType: string; extension: string }> {
  const problem = imageUriProblem(contentUri);
  if (problem !== null) {
    const message = `an image is served from an unexpected location (${problem}); only Google image URLs are fetched`;
    throw new SourceFailure('SOURCE_UNSUPPORTED', message, { retryable: false, fix: REINSERT_FIX });
  }
  const { response, fromDocsHost } = await download(op, contentUri);
  const failure = statusFailure(op, response);
  if (failure) throw failure;
  if (fromDocsHost) await requireImageType(response);
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > op.limits.maxMediaBytes) {
    await response.body?.cancel().catch(() => {});
    throw tooLarge(op, declared);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > op.limits.maxMediaBytes) throw tooLarge(op, bytes.byteLength);
  if (bytes.byteLength === 0) {
    throw new SourceFailure('SOURCE_UNAVAILABLE', 'an image download returned no bytes', { retryable: true });
  }
  const type = sniffImage(bytes);
  if (!type) {
    throw new SourceFailure('CONTENT_IMAGE_TYPE', 'an image is not a JPEG, PNG, GIF, WebP or AVIF file', {
      retryable: false,
      fix: 'Insert the image as JPEG or PNG.',
    });
  }
  return { bytes, ...type };
}
