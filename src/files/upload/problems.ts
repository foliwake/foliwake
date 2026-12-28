// How an upload step refuses a request: an HTTP status, a stable code and a plain message (files-routes.ts sends it).
export class UploadProblem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** More of the answer, such as the part the session expects next. */
    readonly detail: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export const unknownSession = () => new UploadProblem(404, 'UPLOAD_UNKNOWN', 'There is no such upload session.');

export const sessionConflict = (nextPart?: number) =>
  new UploadProblem(
    409,
    'UPLOAD_CONFLICT',
    'Another request changed this upload session; ask for its state and go on from its next part.',
    nextPart === undefined ? {} : { nextPart },
  );

/** How long a client waits before it sends a request again that the storage was too busy for, in seconds. */
const STORE_RETRY_AFTER_S = 5;

/**
 * The storage is asked too much at the moment. Some of the request may be done, the file itself may be stored; the same
 * request may be sent again, since every write is create-only or over the version that was read.
 */
export const storeBusy = () =>
  new UploadProblem(503, 'STORE_BUSY', 'The storage is busy; send the same request again shortly.', {
    retryAfter: STORE_RETRY_AFTER_S,
  });

/** How long a client waits before it asks again when this server takes no more uploads at the moment, in seconds. */
const UPLOADS_RETRY_AFTER_S = 5;

/** Refused at once, before anything of the request was done. */
export const uploadsBusy = (message: string) =>
  new UploadProblem(503, 'FILE_UPLOADS_BUSY', message, { retryAfter: UPLOADS_RETRY_AFTER_S });
