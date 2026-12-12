// The download of a document image's `contentUri` through the approved fetch: docs.google.com is requested
// without following redirects (its only accepted redirect leads to the user-content domain, requested on its
// own), and its answer must be an image. Failures name no URL.
import type { OperationContext } from 'foliwake/plugin-api';

import { approvedFetch } from './approved-fetch.js';
import { DOCS_HOST, isUserContentHost, locationProblem } from './image-hosts.js';
import { SourceFailure } from './source-failure.js';

// Where Google sends a reader who has no access to a docs.google.com image.
const SIGN_IN_HOST = 'accounts.google.com';
const REDIRECT_STATUSES = Object.freeze([301, 302, 303, 307, 308]);
export const REINSERT_FIX = 'Re-insert the image (Insert → Image → Upload from computer).';
const NO_ACCESS_FIX =
  "Share the document (or its Drive folder) with this source's Google account — for a service " +
  'account its e-mail address, as Viewer — then sync again.';

/**
 * The response for an image URL, and whether docs.google.com itself gave it. A docs.google.com URL is
 * requested without following redirects: its only accepted redirect is one to the user-content domain, which
 * is then requested on its own (every engine check applies to it again).
 */
export async function download(
  op: OperationContext,
  contentUri: string,
): Promise<{ response: Response; fromDocsHost: boolean }> {
  const init = { method: 'GET' as const, headers: { accept: 'image/*' } };
  if (new URL(contentUri).hostname !== DOCS_HOST) {
    return { response: await approvedFetch(op, contentUri, init, 'image download'), fromDocsHost: false };
  }
  const manual = { ...init, redirect: 'manual' as const };
  const first = await approvedFetch(op, contentUri, manual, 'image download');
  const location = first.headers.get('location');
  if (!REDIRECT_STATUSES.includes(first.status) || location === null) return { response: first, fromDocsHost: true };
  await first.body?.cancel().catch(() => {});
  const target = redirectTarget(location, contentUri);
  return { response: await approvedFetch(op, target, init, 'image download'), fromDocsHost: false };
}

/** The checked target of a docs.google.com image redirect: an https URL on the user-content domain. */
function redirectTarget(location: string, from: string): string {
  let target;
  try {
    target = new URL(location, from).href;
  } catch {
    target = location;
  }
  const problem = locationProblem(target, isUserContentHost);
  if (problem === null) return target;
  if (URL.canParse(target) && new URL(target).hostname === SIGN_IN_HOST) throw noAccess('a Google sign-in page');
  const message =
    `an image on ${DOCS_HOST} redirects to an unexpected location (${problem}); ` +
    'only Google image URLs are fetched';
  throw new SourceFailure('SOURCE_UNSUPPORTED', message, { retryable: false, fix: REINSERT_FIX });
}

/** Refuses a docs.google.com answer that is not an image (a sign-in or error page instead of the image). */
export async function requireImageType(response: Response): Promise<void> {
  const [type = ''] = (response.headers.get('content-type') ?? '').split(';');
  const mediaType = type.trim().toLowerCase();
  if (mediaType.startsWith('image/')) return;
  await response.body?.cancel().catch(() => {});
  throw noAccess(mediaType === '' ? 'a page without a content type' : `a ${mediaType.slice(0, 40)} page`);
}

/** The failure for an image Google did not give this source's account. */
function noAccess(answer: string): SourceFailure {
  const message =
    "an image of the document could not be read as this source's Google account: " +
    `${DOCS_HOST} answered with ${answer} instead of the image`;
  return new SourceFailure('SOURCE_FORBIDDEN', message, { retryable: false, fix: NO_ACCESS_FIX });
}
