// The bytes of files, outside core's JSON calls (src/http/session-media.ts): an original sent, and read whole or its
// first part, and the small picture of a version. All carry the session's CSRF header, so a thumbnail is fetched, never
// named in an <img>.
// Only an <audio> or a <video> names an address: the server takes it from a player of this page without the header.
import { busyPauseOf, sleep, waitOf } from '../../../src/files/upload/busy';
import type { ApiErrorBody } from './types';
import { ApiError, CSRF_HEADER, type AdminApi } from './client';
import type { StoredFile } from './media-types';
import { readAtMost, shortJson } from './read-bytes';

export type ThumbnailProfile = 'grid' | 'detail';

export interface PictureOf {
  site: string;
  item: string;
  version: number;
}

const enc = encodeURIComponent;

/** One request about bytes, with the CSRF header; a refusal throws ApiError. */
export async function send(api: AdminApi, path: string, init: RequestInit): Promise<Response> {
  const headers = new Headers(init.headers);
  if (api.csrfToken) headers.set(CSRF_HEADER, api.csrfToken);
  const response = await fetch(path, { ...init, credentials: 'same-origin', headers }).catch((error: unknown) => {
    if (init.signal?.aborted) throw error;
    throw new ApiError(0, { code: 'NETWORK', message: 'The admin server could not be reached.' });
  });
  if (response.ok) return response;
  if (response.status === 401) api.onUnauthorized?.();
  const body = (await shortJson(response)) as ApiErrorBody | null;
  throw new ApiError(response.status, body?.error);
}

/**
 * Does the work again for as long as the server is busy with other files, or the account made too many requests within
 * a minute: as long as an upload of any other file waits, and no longer than the signal lets it.
 */
async function whenFree<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  const until = Date.now() + waitOf({});
  for (;;) {
    try {
      return await work();
    } catch (error) {
      const pause = error instanceof ApiError ? busyPauseOf(error.code) : null;
      if (pause === null || Date.now() + pause * 1000 >= until) throw error;
      await sleep(pause * 1000, signal);
    }
  }
}

/**
 * Stores the original in the site's private storage; sending the same bytes again changes nothing. Whether they were
 * stored now: false when the storage had them, null when the server's answer does not say it (cut off on its way).
 */
export async function sendOriginal(
  api: AdminApi,
  site: string,
  file: StoredFile,
  body: Blob,
  signal: AbortSignal,
): Promise<boolean | null> {
  const path = `/api/sites/${enc(site)}/files/${file.sha256}.${file.ext}`;
  const response = await whenFree(signal, () => send(api, path, { method: 'PUT', body, signal }));
  const answer = (await shortJson(response)) as { created?: unknown } | null;
  return typeof answer?.created === 'boolean' ? answer.created : null;
}

const versionPath = ({ site, item, version }: PictureOf): string =>
  `/api/sites/${enc(site)}/media/items/${enc(item)}/versions/${version}`;

/** Where a player reads a recording or a video. */
export const originalAddress = versionPath;

/** Asks the server to answer as it would answer a player (src/http/player-request.ts). */
const PLAYER_HEADER = 'X-Foliwake-Player';

/** Fails with the server's reason when a player would not get a version. It asks for the first byte only. */
export async function whyUnplayed(api: AdminApi, of: PictureOf, signal: AbortSignal): Promise<void> {
  const headers = { Range: 'bytes=0-0', [PLAYER_HEADER]: '1' };
  const response = await send(api, versionPath(of), { method: 'GET', headers, signal });
  // That it answers is all there is to know, also of a server that sends the whole file.
  await response.body?.cancel();
}

/** The original of a version as it was uploaded, under the name the server gives the file. */
export async function original(api: AdminApi, of: PictureOf): Promise<{ name: string; blob: Blob }> {
  const response = await send(api, versionPath(of), { method: 'GET' });
  const [, name = 'picture'] = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') ?? '') ?? [];
  return { name, blob: await response.blob() };
}

/** A version to be read by the page: `bytes` is its size. */
export interface FileToRead extends PictureOf {
  bytes: number;
}

/**
 * The first `most` bytes of a version, or all of a smaller one. No more than that is asked of the server, nor taken
 * from it, and a file that arrives cut off fails.
 */
export async function readVersion(
  api: AdminApi,
  { bytes, ...of }: FileToRead,
  most: number,
  signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  const length = Math.min(bytes, most);
  if (length === 0) return new Uint8Array();
  const headers = length < bytes ? { Range: `bytes=0-${length - 1}` } : undefined;
  const response = await send(api, versionPath(of), { method: 'GET', signal, ...(headers ? { headers } : {}) });
  return readAtMost(response, length);
}

/** The long side of a `detail` picture, at most (src/media/thumbnail.ts). */
export const DETAIL_SIDE = 1600;

/** A small picture of a version; the browser keeps it and asks the server every time whether it still may. */
export async function thumbnail(
  api: AdminApi,
  of: PictureOf,
  profile: ThumbnailProfile,
  signal: AbortSignal,
): Promise<Blob> {
  return (await send(api, `${versionPath(of)}/thumb/${profile}`, { method: 'GET', signal })).blob();
}
