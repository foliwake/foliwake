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
