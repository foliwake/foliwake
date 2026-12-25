// The bytes of pictures, outside core's JSON calls (src/http/session-media.ts): an original sent whole, and the small
// picture of a version. Both carry the session's CSRF header, so a thumbnail is fetched, never named in an <img>.
import type { ApiErrorBody } from './types';
import { ApiError, CSRF_HEADER, type AdminApi } from './client';
import type { StoredFile } from './media-types';

export type ThumbnailProfile = 'grid' | 'detail';

export interface PictureOf {
  site: string;
  item: string;
  version: number;
}

const enc = encodeURIComponent;

async function send(api: AdminApi, path: string, init: RequestInit): Promise<Response> {
  const headers = api.csrfToken ? { [CSRF_HEADER]: api.csrfToken } : undefined;
  const response = await fetch(path, { ...init, credentials: 'same-origin', ...(headers ? { headers } : {}) }).catch(
    (error: unknown) => {
      if (init.signal?.aborted) throw error;
      throw new ApiError(0, { code: 'NETWORK', message: 'The admin server could not be reached.' });
    },
  );
  if (response.ok) return response;
  if (response.status === 401) api.onUnauthorized?.();
  const body = (await response.json().catch(() => null)) as ApiErrorBody | null;
  throw new ApiError(response.status, body?.error);
}

/** Stores the original in the site's private storage; sending the same bytes again changes nothing. */
export async function sendOriginal(
  api: AdminApi,
  site: string,
  file: StoredFile,
  body: Blob,
  signal: AbortSignal,
): Promise<void> {
  await send(api, `/api/sites/${enc(site)}/files/${file.sha256}.${file.ext}`, { method: 'PUT', body, signal });
}

/** A small picture of a version; the browser keeps it and asks the server every time whether it still may. */
export async function thumbnail(
  api: AdminApi,
  { site, item, version }: PictureOf,
  profile: ThumbnailProfile,
  signal: AbortSignal,
): Promise<Blob> {
  const path = `/api/sites/${enc(site)}/media/items/${enc(item)}/versions/${version}/thumb/${profile}`;
  return (await send(api, path, { method: 'GET', signal })).blob();
}
