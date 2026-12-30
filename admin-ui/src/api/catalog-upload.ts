// A file of any kind sent from the browser into the storage of a site, as the command line sends it: the same client of
// the same routes (src/files/upload/client-run.ts, docs/contracts/files-api.md "Files of the media catalog"), with the
// session in place of a key. At most one part of it is in memory. The server keeps what it has of a file for a week,
// if it is not restarted meanwhile (website/guide/media.md), so the same file chosen again goes on where it stopped.
import { UploadClientError } from '../../../src/files/upload/client-http';
import { runUpload } from '../../../src/files/upload/client-run';
import { type AdminApi, ApiError, CSRF_HEADER } from './client';
import { send } from './media-files';
import type { StoredFile } from './media-types';
import { shortJson } from './read-bytes';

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
  // The file is stored, and whether it is accepted is not known: no refusal, whatever the status.
  if (error.code === 'FILE_CHECK_WAIT_TIMEOUT') return new ApiError(0, { code: error.code, message: wordsOf(error) });
  return new ApiError(error.status, { code: error.code, message: wordsOf(error) });
}

const headersOf = (api: AdminApi): Record<string, string> => (api.csrfToken ? { [CSRF_HEADER]: api.csrfToken } : {});

export interface SendingFile {
  signal: AbortSignal;
  /** How much of a file in parts the server has, from 0 to 1. */
  onShare(share: number): void;
  /** The address of an upload in parts. */
  onSession?(href: string): void;
}

/**
 * Sends the file unless the storage has it; settles when the storage has it and the server checked it. Whether any of
 * it was stored now: false when the storage had the file. An upload in parts stores it, also when it only had to be
 * ended.
 */
export async function sendFile(
  api: AdminApi,
  site: string,
  { sha256, bytes, ext }: StoredFile,
  file: File,
  { signal, onShare, onSession }: SendingFile,
): Promise<boolean> {
  const read = async (offset: number, length: number) =>
    new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
  let isInParts = false;
  const options = {
    origin: window.location.origin,
    site,
    purpose: 'catalog' as const,
    headers: headersOf(api),
    signal,
    sha256: sha256Of,
    onTaken: (taken: number) => onShare(taken / bytes),
    onSession: (href: string) => {
      isInParts = true;
      onSession?.(href);
    },
  };
  try {
    const { sent } = await runUpload(options, { sha256, bytes, ext, name: file.name, read });
    return isInParts || sent > 0;
  } catch (error) {
    signal.throwIfAborted();
    throw failureOf(api, error);
  }
}

/** How long the server has to give up an upload. */
const CANCEL_MS = 15_000;

const failed = (code: string, message: string) => new ApiError(0, { code, message });

/** The states an upload ends in (src/files/upload/sessions.ts). */
const ENDED: ReadonlySet<unknown> = new Set(['aborted', 'complete', 'refused']);

/** Whether the server says that the upload ended, whatever ended it. */
const isEnded = (answer: unknown): boolean => ENDED.has((answer as { state?: unknown } | null)?.state);

async function askToCancel(api: AdminApi, href: string, signal: AbortSignal): Promise<void> {
  try {
    const response = await send(api, href, { method: 'DELETE', signal });
    if (!isEnded(await shortJson(response))) throw failed('UPLOAD_UNCONFIRMED', 'The server did not confirm it.');
  } catch (error) {
    const isUnknown = error instanceof ApiError && error.code === 'UPLOAD_UNKNOWN';
    if (!isUnknown) throw error;
  }
}

/** Has the server give up what it has of an upload; fails with the reason unless the server says that it ended. */
export async function cancelUpload(api: AdminApi, href: string, withinMs: number = CANCEL_MS): Promise<void> {
  const signal = AbortSignal.timeout(withinMs);
  try {
    await askToCancel(api, href, signal);
  } catch (error) {
    throw signal.aborted ? failed('UPLOAD_UNCONFIRMED', 'The server did not answer in time.') : error;
  }
}
