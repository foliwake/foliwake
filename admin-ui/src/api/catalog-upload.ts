// A file of any kind sent from the browser into the storage of a site, as the command line sends it: the same client of
// the same routes (src/files/upload/client-run.ts, docs/contracts/files-api.md "Files of the media catalog"), with the
// session in place of a key. At most one part of it is in memory. What the server has of a file stays there for a week,
// so the same file chosen again goes on where it stopped, also after the page was closed.
import { UploadClientError } from '../../../src/files/upload/client-http';
import { runUpload } from '../../../src/files/upload/client-run';
import { type AdminApi, ApiError, CSRF_HEADER } from './client';
import { send } from './media-files';
import type { StoredFile } from './media-types';

/** The SHA-256 of bytes in memory, in lowercase hex. */
export async function sha256Of(bytes: ArrayBuffer | Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** What the person is told in place of words that are meant for a command line. */
const SAID: Readonly<Record<string, string>> = {
  UPLOAD_ANSWER_LOST: 'The connection was lost. Upload again to go on where it stopped.',
  UPLOAD_NO_PROGRESS: 'The server did not take the file in many tries. Upload again to go on where it stopped.',
  UPLOAD_WAIT_TIMEOUT: 'Somebody else is still sending the same file. Upload again later.',
  FILE_CHECK_WAIT_TIMEOUT: 'The server is still checking the file. Upload again later: nothing is sent twice.',
  UPLOAD_HASH_MISMATCH: 'The file changed while it was sent. Leave it out and choose it again.',
};

const UNREADABLE = 'The file could not be read any more. Leave it out and choose it again.';

const wordsOf = ({ code, message }: UploadClientError): string => SAID[code] ?? message.slice(`${code}: `.length);

/** A failed upload, told as every other failed request of the dashboard. */
function failureOf(api: AdminApi, error: unknown): ApiError {
  if (!(error instanceof UploadClientError)) return new ApiError(0, { code: 'FILE_UNREADABLE', message: UNREADABLE });
  if (error.status === 401) api.onUnauthorized?.();
  return new ApiError(error.status, { code: error.code, message: wordsOf(error) });
}

const headersOf = (api: AdminApi): Record<string, string> => (api.csrfToken ? { [CSRF_HEADER]: api.csrfToken } : {});

export interface SendingFile {
  signal: AbortSignal;
  /** How much of a file in parts the server has, from 0 to 1. */
  onShare(share: number): void;
  /** The address of an upload in parts. */
  onSession(href: string): void;
}

/** Sends the file unless the storage has it; settles when the storage has it and the server checked it. */
export async function sendFile(
  api: AdminApi,
  site: string,
  { sha256, bytes, ext }: StoredFile,
  file: File,
  { signal, onShare, onSession }: SendingFile,
): Promise<void> {
  const read = async (offset: number, length: number) =>
    new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
  const options = {
    origin: window.location.origin,
    site,
    purpose: 'catalog' as const,
    headers: headersOf(api),
    signal,
    sha256: sha256Of,
    onTaken: (taken: number) => onShare(taken / bytes),
    onSession,
  };
  try {
    await runUpload(options, { sha256, bytes, ext, name: file.name, read });
  } catch (error) {
    signal.throwIfAborted();
    throw failureOf(api, error);
  }
}

/** The upload is not there any more: it ended, or nobody knows it. */
const isGone = (status: number): boolean => status === 404 || status === 410;

/** Has the server give up what it has of an upload; fails with the reason when it did not. */
export async function cancelUpload(api: AdminApi, href: string): Promise<void> {
  await send(api, href, { method: 'DELETE' }).then(
    // Read to its end, so that the browser gives the connection back.
    (response) => response.arrayBuffer(),
    (error: unknown) => {
      if (!(error instanceof ApiError) || !isGone(error.status)) throw error;
    },
  );
}
