// A check that gave no verdict: the pool had no room, the check took too long, or its thread ended. It says nothing
// about the file, so no caller may store, accept or refuse the file for it: the same request may be made again.

export type UnfinishedCode = 'FILE_CHECK_BUSY' | 'FILE_CHECK_TIMEOUT' | 'FILE_CHECK_FAILED';

export class CheckUnfinished extends Error {
  constructor(
    readonly code: UnfinishedCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}
